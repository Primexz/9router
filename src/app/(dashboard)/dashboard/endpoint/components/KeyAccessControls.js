"use client";

import { useState } from "react";
import { Button, Input, Select } from "@/shared/components";

const MODES = [
  { value: "all", label: "Unrestricted" },
  { value: "allow", label: "Allow selected" },
  { value: "block", label: "Block selected" },
];

export default function KeyAccessControls({ mode, entries, onModeChange, onAdd, onRemove, onBrowse }) {
  const [entry, setEntry] = useState("");
  const addEntry = () => {
    onAdd(entry.trim());
    setEntry("");
  };

  return (
    <div className="flex flex-col gap-2">
      <Select label="Model access" aria-label="Model access" options={MODES} value={mode} onChange={(e) => onModeChange(e.target.value)} />
      {mode !== "all" && (
        <>
          <p className="text-xs text-text-muted">
            {mode === "allow"
              ? (entries.length ? "This key can call only the selected models and combos." : "This key cannot call any models until you add an entry.")
              : (entries.length ? "Combos skip blocked models." : "The blocklist is empty. This key can call all models.")}
          </p>
          <div className="flex flex-wrap gap-1">
            {entries.map((value) => (
              <button key={value} type="button" aria-label={`Remove ${value}`} onClick={() => onRemove(value)}
                className="flex items-center gap-1 rounded-xl border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-xs">
                {value}<span aria-hidden="true" className="material-symbols-outlined text-sm">close</span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <Input aria-label="Model or combo ID" placeholder="Model, combo, or search/fetch provider ID" value={entry}
              onChange={(e) => setEntry(e.target.value)} onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); addEntry(); }
              }} />
            <Button type="button" size="sm" variant="ghost" disabled={!entry.trim()} onClick={addEntry}>Add</Button>
          </div>
          <Button type="button" size="sm" variant="secondary" onClick={onBrowse}>Browse models and combos</Button>
        </>
      )}
    </div>
  );
}
