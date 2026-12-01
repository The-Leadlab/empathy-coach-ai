#!/usr/bin/env python3
"""
Continued QLoRA SFT on top of merged empathy-coach-qwen14-merged-v2 → v3.

Does NOT overwrite v2. Loads merged-v2, adds a fresh LoRA, trains one short
epoch, merges to merged-v3 only.

  python runpod-continue-qwen14b-v3.py \
    --train /workspace/train_v3.jsonl \
    --base /workspace/models/empathy-coach-qwen14-merged-v2 \
    --output /workspace/models/empathy-coach-qwen14-merged-v3 \
    --epochs 1 --max-seq-length 2048 --batch-size 1 --grad-accum 8 --lr 5e-5
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from unsloth import FastLanguageModel
from datasets import Dataset
from trl import SFTConfig, SFTTrainer

ALLOWED_ROLES = frozenset({"system", "user", "assistant"})


def sanitize_messages(messages):
    clean = []
    for m in messages or []:
        role = m.get("role")
        if role not in ALLOWED_ROLES:
            continue
        content = m.get("content")
        if content is None:
            content = ""
        text = str(content).strip()
        if role != "system" and not text:
            continue
        clean.append({"role": role, "content": text if text else " "})
    return clean


def load_jsonl_messages(path: Path) -> Dataset:
    rows = []
    with path.open(encoding="utf-8") as f:
        for line_no, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError as e:
                print(f"Skipping bad JSONL line {line_no}: {e}")
                continue
            messages = sanitize_messages(obj.get("messages"))
            if len(messages) < 3:
                continue
            rows.append({"messages": messages})
    if not rows:
        raise SystemExit(f"No valid conversations in {path}")
    return Dataset.from_list(rows)


def build_text_dataset(dataset: Dataset, tokenizer) -> Dataset:
    def to_text(row):
        text = tokenizer.apply_chat_template(
            row["messages"],
            tokenize=False,
            add_generation_prompt=False,
        )
        if not isinstance(text, str):
            raise ValueError(f"Chat template returned {type(text)!r}, expected str")
        text = text.strip()
        if not text:
            raise ValueError("Empty chat template output")
        return {"text": text}

    return dataset.map(
        to_text,
        remove_columns=dataset.column_names,
        desc="Building text column",
        num_proc=1,
    )


def build_sft_config(args, out_path: Path) -> SFTConfig:
    common = dict(
        output_dir=str(out_path / "checkpoints"),
        num_train_epochs=args.epochs,
        per_device_train_batch_size=args.batch_size,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.lr,
        logging_steps=10,
        save_strategy="epoch",
        bf16=True,
        dataset_num_proc=1,
    )
    try:
        return SFTConfig(max_length=args.max_seq_length, **common)
    except TypeError:
        return SFTConfig(**common)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--train", required=True)
    p.add_argument(
        "--base",
        default="",
        help="Path to merged v1 OR leave empty and use --adapter",
    )
    p.add_argument(
        "--adapter",
        default="",
        help="Path to existing LoRA checkpoint (e.g. checkpoint-1680) to continue from",
    )
    p.add_argument("--output", required=True, help="Path for merged v3 (must not be v2)")
    p.add_argument("--max-seq-length", type=int, default=2048)
    p.add_argument("--epochs", type=int, default=1)
    p.add_argument("--batch-size", type=int, default=1)
    p.add_argument("--grad-accum", type=int, default=8)
    p.add_argument("--lr", type=float, default=5e-5)
    p.add_argument("--lora-r", type=int, default=16)
    p.add_argument("--lora-alpha", type=int, default=16)
    args = p.parse_args()

    train_path = Path(args.train)
    out_path = Path(args.output)
    out_path.mkdir(parents=True, exist_ok=True)

    adapter_path = Path(args.adapter) if args.adapter else None
    base_path = Path(args.base) if args.base else None

    if adapter_path and adapter_path.exists():
        # Continue from prior LoRA (same weights that produced merged v1).
        # Unsloth loads adapter+base; do NOT wrap get_peft_model again.
        print(f"CONTINUED SFT from LoRA adapter: {adapter_path}")
        model, tokenizer = FastLanguageModel.from_pretrained(
            model_name=str(adapter_path),
            max_seq_length=args.max_seq_length,
            dtype=None,
            load_in_4bit=True,
        )
        if hasattr(model, "print_trainable_parameters"):
            model.print_trainable_parameters()
    elif base_path and base_path.exists():
        print(f"CONTINUED SFT from merged base: {base_path}")
        model, tokenizer = FastLanguageModel.from_pretrained(
            model_name=str(base_path),
            max_seq_length=args.max_seq_length,
            dtype=None,
            load_in_4bit=True,
        )
        model = FastLanguageModel.get_peft_model(
            model,
            r=args.lora_r,
            target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"],
            lora_alpha=args.lora_alpha,
            lora_dropout=0,
            bias="none",
            use_gradient_checkpointing="unsloth",
            random_state=3407,
        )
    else:
        raise SystemExit("Provide --adapter (preferred) or --base path to existing trained weights")

    print(f"Train file: {train_path}")
    if "merged-v2" in str(out_path).rstrip("/"):
        raise SystemExit("Refuse to write over merged-v2 — pass --output …/merged-v3")
    print(f"Output v3: {out_path}")

    dataset = load_jsonl_messages(train_path)
    print(f"Training examples: {len(dataset)}")

    text_dataset = build_text_dataset(dataset, tokenizer)
    print(f"Text column ready: {len(text_dataset)} rows")

    sft_args = build_sft_config(args, out_path)
    trainer = SFTTrainer(
        model=model,
        processing_class=tokenizer,
        train_dataset=text_dataset,
        args=sft_args,
    )

    trainer.train()
    print("Merging continued LoRA into v3…")
    model.save_pretrained_merged(str(out_path), tokenizer, save_method="merged_16bit")
    tokenizer.save_pretrained(str(out_path))
    print(f"Done. Merged v3: {out_path}")
    print("IMPORTANT: stop this RunPod train pod now — do not leave it idle.")


if __name__ == "__main__":
    main()
