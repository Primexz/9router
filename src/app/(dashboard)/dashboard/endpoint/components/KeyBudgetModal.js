"use client";

import { useRef, useState } from "react";
import { Button, Input, Modal, ModelSelectModal } from "@/shared/components";

import KeyAccessControls from "./KeyAccessControls";

export default function KeyBudgetModal({ apiKey, onClose, onSaved }) {
  const [name, setName] = useState("");
  const [limit, setLimit] = useState(apiKey.monthlyCostLimitUsd ?? "");
  const [mode, setMode] = useState(!apiKey.access?.restricted ? "all" : apiKey.access.block ? "block" : "allow");
  const [entries, setEntries] = useState(apiKey.access?.block ?? apiKey.access?.allow ?? []);
  const [budgets, setBudgets] = useState(() => Object.entries(apiKey.modelBudgets || {}).map(([model, usd]) => ({ model, usd: String(usd) })));
  const [target, setTarget] = useState("");
  const [preview, setPreview] = useState(null);
  const [checking, setChecking] = useState(false);
  const previewRequest = useRef(0);

  function draft() {
    const modelBudgets = Object.create(null);
    for (const { model, usd } of budgets) {
      const id = model.trim();
      if (!id || !usd.trim() || !Number.isFinite(Number(usd)) || Number(usd) < 0) {
        throw new Error("Enter a model and a nonnegative amount for every budget.");
      }
      if (Object.hasOwn(modelBudgets, id)) throw new Error(`Duplicate budget for ${id}.`);
      modelBudgets[id] = Number(usd);
    }
    const access = mode === "all" ? { restricted: false } : { restricted: true, [mode]: entries };
    return { access, modelBudgets, monthlyCostLimitUsd: limit === "" ? null : Number(limit) };
  }

  const revision = JSON.stringify([mode, entries, limit, budgets, target]);
  async function checkPreview() {
    const sequence = ++previewRequest.current;
    setChecking(true);
    try {
      const response = await fetch("/api/keys/preview", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...draft(), target, keyId: apiKey.id }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Preview failed.");
      if (sequence === previewRequest.current) setPreview({ revision, ...result });
    } catch (error) {
      if (sequence === previewRequest.current) setPreview({ revision, error: error.message });
    } finally {
      if (sequence === previewRequest.current) setChecking(false);
    }
  }

  function editBudget(index, field, value) {
    setBudgets(rows => rows.map((row, i) => i === index ? { ...row, [field]: value } : row));
  }

  const [picking, setPicking] = useState(false);
  const [aliases, setAliases] = useState({});

  function add(value) {
    if (!value) return;
    setEntries((prev) => prev.some((item) => item.toLowerCase() === value.toLowerCase()) ? prev : [...prev, value]);
  }

  function remove(value) {
    setEntries((prev) => prev.filter((item) => item.toLowerCase() !== value.toLowerCase()));
  }

  async function browse() {
    setPicking(true);
    try {
      const response = await fetch("/api/models/alias");
      if (response.ok) setAliases((await response.json()).aliases || {});
    } catch (error) {
      console.log("Error loading model aliases:", error);
    }
  }

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const editing = Boolean(apiKey.id);

  async function submit(event) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const body = draft();
      if (!editing) body.name = name.trim();
      const response = await fetch(editing ? `/api/keys/${apiKey.id}` : "/api/keys", {
        method: editing ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to save API key");
      await onSaved(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  if (picking) {
    return (
      <ModelSelectModal isOpen title={mode === "block" ? "Block models and combos" : "Allow models and combos"}
        modelAliases={aliases} addedModelValues={entries} closeOnSelect={false}
        onSelect={(model) => add(model.value)} onDeselect={(model) => remove(model.value)} onClose={() => setPicking(false)} />
    );
  }
  return (
    <Modal isOpen title={editing ? `Limits for ${apiKey.name}` : "Create API Key"} onClose={() => !saving && onClose()}>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        {!editing && (
          <Input id="key-name" label="Key Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Production Key" />
        )}
        <Input
          id="key-monthly-limit" label="Monthly API Cost limit (USD)" type="number" min="0" step="any"
          value={limit} onChange={(e) => setLimit(e.target.value)} placeholder="Unlimited"
          hint="Leave blank to use only account limits. The allowance resets on the first of each month at 00:00 UTC."
        />
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm font-medium">Monthly model budgets (USD)</legend>
          {budgets.map(({ model, usd }, i) => (
            <div key={i} className="grid grid-cols-[minmax(0,1fr)_6rem_auto] items-center gap-2">
              <Input aria-label={`Budget model ${i + 1}`} placeholder="Model ID or alias" value={model}
                onChange={e => editBudget(i, "model", e.target.value)} />
              <Input aria-label={`Monthly USD for model ${i + 1}`} type="number" min="0" step="any"
                value={usd} onChange={e => editBudget(i, "usd", e.target.value)} />
              <Button type="button" size="sm" variant="ghost" aria-label={`Remove budget ${i + 1}`}
                onClick={() => setBudgets(rows => rows.filter((_, n) => n !== i))}>Remove</Button>
              {apiKey.modelUsage && Object.hasOwn(apiKey.modelBudgets || {}, model) &&
                <span className="col-span-full text-xs text-text-muted">${apiKey.modelUsage.spend[model] || 0} spent this month</span>}
            </div>
          ))}
          <Button type="button" size="sm" variant="secondary" onClick={() => setBudgets(rows => [...rows, { model: "", usd: "" }])}>Add model budget</Button>
        </fieldset>
        <KeyAccessControls mode={mode} entries={entries} onModeChange={setMode} onAdd={add} onRemove={remove} onBrowse={browse} />
        <div className="flex flex-col gap-2">
          <Input id="key-preview-target" label="Access preview" placeholder="Model, alias, or combo ID" value={target}
            onChange={e => setTarget(e.target.value)} onKeyDown={e => {
              if (e.key === "Enter") { e.preventDefault(); if (target.trim()) checkPreview(); }
            }} />
          <Button type="button" size="sm" variant="secondary" loading={checking} disabled={!target.trim()} onClick={checkPreview}>Preview access</Button>
          {preview?.revision === revision && (
            <div role="status" className="text-sm">
              <p>{preview.error || preview.reason || (preview.eligible ? "Eligible targets" : "No eligible targets")}</p>
              {!preview.reason && preview.targets?.map(({ path, target: id, status, via }, i) => (
                <p key={i} className="break-all text-xs text-text-muted">{via && `(${via}) `}{path.join(" / ")}{path.at(-1) !== id && ` → ${id}`} · {status}</p>
              ))}
            </div>
          )}
        </div>
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
        <div className="flex gap-2">
          <Button type="submit" fullWidth loading={saving} disabled={!editing && !name.trim()}>
            {editing ? "Save" : "Create"}
          </Button>
          <Button type="button" variant="ghost" fullWidth disabled={saving} onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </Modal>
  );
}
