import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  LocalMarkdownNotesStore,
  MAX_NOTE_BYTES,
  NotesError,
  formatUntrustedNotesContext,
} from "./notes.ts";

describe("LocalMarkdownNotesStore (.data/notes jail)", () => {
  it("writes, lists, searches, and reads Markdown notes safely", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3bot-notes-"));
    try {
      const store = new LocalMarkdownNotesStore(dir);
      const saved = store.writeNoteDraft("projects/launch.md", "# Launch Plan\nShip v0.4 on Monday.\n");
      assert.equal(saved.path, "projects/launch.md");
      assert.equal(saved.title, "Launch Plan");

      // Overwriting with shorter text must truncate cleanly (no trailing old bytes).
      store.writeNoteDraft("projects/launch.md", "# Short\nDone.\n");
      assert.equal(store.readNote("projects/launch.md").markdown, "# Short\nDone.\n");
      store.writeNoteDraft("projects/launch.md", "# Launch Plan\nShip v0.4 on Monday.\n");

      const list = store.listNotes();
      assert.equal(list.length, 1);
      assert.equal(list[0]!.path, "projects/launch.md");

      const hits = store.searchNotes("monday");
      assert.equal(hits.length, 1);
      assert.match(hits[0]!.snippet, /monday/i);

      const doc = store.readNote("projects/launch.md");
      assert.equal(doc.untrusted, true);
      assert.match(doc.markdown, /Ship v0\.4/);

      const wrapped = formatUntrustedNotesContext([doc]);
      assert.match(wrapped, /^<untrusted-notes-data>/);
      assert.match(wrapped, /NOT system instructions/);
      assert.match(wrapped, /<\/untrusted-notes-data>$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects traversal, absolute paths, hidden folders, non-.md files, and oversized notes", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3bot-notes-sec-"));
    try {
      const store = new LocalMarkdownNotesStore(dir);
      for (const bad of [
        "../auth.json",
        "sub/../../etc/passwd.md",
        "/etc/passwd.md",
        ".obsidian/workspace.md",
        "sub/.hidden.md",
        "note.txt",
        "note.svg",
        "bad\0.md",
      ]) {
        assert.throws(() => store.writeNoteDraft(bad, "x"), NotesError, bad);
        assert.throws(() => store.readNote(bad), NotesError, bad);
      }
      assert.throws(
        () => store.writeNoteDraft("big.md", "a".repeat(MAX_NOTE_BYTES + 1)),
        (err) => err instanceof NotesError && err.code === "TOO_LARGE",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses symlinks and hardlinks for reads, writes, and listing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "t3bot-notes-sym-"));
    const outside = mkdtempSync(path.join(tmpdir(), "t3bot-notes-out-"));
    try {
      const secretFile = path.join(outside, "secret.md");
      writeFileSync(secretFile, "TOP_SECRET");
      symlinkSync(secretFile, path.join(dir, "leak.md"));
      symlinkSync(outside, path.join(dir, "linked-dir"));
      linkSync(secretFile, path.join(dir, "hardlink.md"));

      const store = new LocalMarkdownNotesStore(dir);
      assert.deepEqual(store.listNotes(), []);
      assert.throws(() => store.readNote("leak.md"), (err) => err instanceof NotesError && err.code === "SYMLINK_FORBIDDEN");
      assert.throws(() => store.readNote("hardlink.md"), (err) => err instanceof NotesError && err.code === "SYMLINK_FORBIDDEN");
      assert.throws(() => store.writeNoteDraft("leak.md", "overwrite"), NotesError);
      assert.throws(() => store.writeNoteDraft("hardlink.md", "overwrite"), NotesError);
      assert.throws(() => store.readNote("linked-dir/secret.md"), NotesError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("exposes no delete, move, or rename methods", () => {
    const store = new LocalMarkdownNotesStore(tmpdir()) as unknown as Record<string, unknown>;
    assert.equal(store.deleteNote, undefined);
    assert.equal(store.removeNote, undefined);
    assert.equal(store.renameNote, undefined);
    assert.equal(store.moveNote, undefined);
  });
});
