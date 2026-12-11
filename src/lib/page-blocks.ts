import { sanitizeBlocks } from "./pages.js";
import type { PageBlock } from "./supabase.js";

/**
 * Deterministic block edits for the reporting assistant.
 *
 * The model may only describe an edit as one of three operations against a
 * block id it was shown. Nothing here trusts the model's shape beyond that: an
 * operation on an id that no longer exists is dropped and reported, so a stale
 * draft can never silently rewrite the wrong line.
 */

export type BlockOperation =
  | { op: "update"; id: string; text: string; level?: 1 | 2 | 3 }
  | { op: "delete"; id: string }
  | { op: "insert_after"; id: string; blocks: PageBlock[] }
  | { op: "append_children"; id: string; blocks: PageBlock[] };

export type DroppedOperation = { op: string; id: string; reason: string };

export type ApplyOperationsResult = {
  blocks: PageBlock[];
  applied: number;
  dropped: DroppedOperation[];
};

function cloneBlocks(blocks: PageBlock[]): PageBlock[] {
  return JSON.parse(JSON.stringify(blocks)) as PageBlock[];
}

function applyOne(list: PageBlock[], operation: BlockOperation): boolean {
  const index = list.findIndex((block) => block.id === operation.id);
  if (index !== -1) {
    if (operation.op === "delete") {
      list.splice(index, 1);
      return true;
    }
    if (operation.op === "update") {
      const block = list[index];
      block.text = operation.text;
      if (block.type === "heading" && operation.level) block.level = operation.level;
      return true;
    }
    if (operation.op === "append_children") {
      const block = list[index];
      if (block.type !== "toggle") return false;
      block.children = [...(block.children ?? []), ...cloneBlocks(operation.blocks)];
      return true;
    }
    list.splice(index + 1, 0, ...cloneBlocks(operation.blocks));
    return true;
  }

  for (const block of list) {
    if (block.children?.length && applyOne(block.children, operation)) return true;
  }
  return false;
}

export function applyBlockOperations(blocks: PageBlock[], operations: BlockOperation[]): ApplyOperationsResult {
  const working = cloneBlocks(blocks);
  const dropped: DroppedOperation[] = [];
  let applied = 0;

  for (const operation of operations) {
    if (operation.op === "update" && !operation.text.trim()) {
      dropped.push({ op: operation.op, id: operation.id, reason: "empty text (use delete instead)" });
      continue;
    }
    if ((operation.op === "insert_after" || operation.op === "append_children") && operation.blocks.length === 0) {
      dropped.push({ op: operation.op, id: operation.id, reason: "no blocks to insert" });
      continue;
    }
    if (operation.op === "append_children" && !findBlockById(working, operation.id)) {
      dropped.push({ op: operation.op, id: operation.id, reason: "toggle not found" });
      continue;
    }
    if (applyOne(working, operation)) {
      applied += 1;
    } else {
      dropped.push({ op: operation.op, id: operation.id, reason: "block not found" });
    }
  }

  // The same normaliser a manual save goes through: an update that empties a
  // heading, or an inserted stub, disappears here rather than in storage.
  return { blocks: sanitizeBlocks(working), applied, dropped };
}

export function blockIds(blocks: PageBlock[], into = new Set<string>()): Set<string> {
  for (const block of blocks) {
    into.add(block.id);
    if (block.children?.length) blockIds(block.children, into);
  }
  return into;
}

export function findBlockById(blocks: PageBlock[], id: string): PageBlock | null {
  for (const block of blocks) {
    if (block.id === id) return block;
    if (block.children?.length) {
      const found = findBlockById(block.children, id);
      if (found) return found;
    }
  }
  return null;
}
