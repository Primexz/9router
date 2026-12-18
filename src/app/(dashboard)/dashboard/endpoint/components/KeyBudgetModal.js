"use client";

import { useRef, useState } from "react";
import { Button, Input, Modal, ModelSelectModal, Select } from "@/shared/components";
import { PROVIDER_USAGE_LABELS, PROVIDER_USAGE_OPTIONS, readKeyQuota } from "@/shared/utils/keyQuota.js";
import { getQuotaWindowInterval, QUOTA_WINDOW_UNITS } from "@/shared/utils/quotaWindow.js";

import KeyAccessControls from "./KeyAccessControls";

const LIMIT_OPTIONS = [
  { value: "none", label: "No key-wide limit" },
  { value: "usd", label: "USD limit" },
  { value: "tokens", label: "Token limit" },
  { value: "provider", label: "Provider Usage" },
];

const QUOTA_PERIOD_OPTIONS = [
  { value: "monthly", label: "Calendar month" },
  { value: "custom", label: "Custom interval" },
];

export default function KeyBudgetModal({ apiKey, onClose, onSaved }) {
  const [name, setName] = useState("");
  const [limitType, setLimitType] = useState(() => {
    if (apiKey.monthlyCostLimitUsd != null) return "usd";
    if (apiKey.monthlyTokenLimit != null) return "tokens";
    return apiKey.providerUsageLimits ? "provider" : "none";
  });
  const [usdLimit, setUsdLimit] = useState(apiKey.monthlyCostLimitUsd ?? "");
  const [tokenLimit, setTokenLimit] = useState(apiKey.monthlyTokenLimit ?? "");
  const [quotaPeriod, setQuotaPeriod] = useState(apiKey.quotaWindowHours == null ? "monthly" : "custom");
  const [quotaInterval, setQuotaInterval] = useState(() => {
    if (apiKey.quotaWindowHours == null) return { amount: "", unit: "hours" };
    const { unit, amount } = getQuotaWindowInterval(apiKey.quotaWindowHours);
    return { amount, unit: unit.value };
  });
  const [providerLimits, setProviderLimits] = useState(apiKey.providerUsageLimits ?? {});
  const [mode, setMode] = useState(!apiKey.access?.restricted ? "all" : apiKey.access.block ? "block" : "allow");
  const [entries, setEntries] = useState(apiKey.access?.block ?? apiKey.access?.allow ?? []);
  const [budgets, setBudgets] = useState(() => Object.entries(apiKey.modelBudgets || {}).map(([model, usd]) => ({ model, usd: String(usd) })));
  const [target, setTarget] = useState("");
  const [preview, setPreview] = useState(null);
  const [checking, setChecking] = useState(false);
  const previewRequest = useRef(0);
  const hasLocalLimit = limitType === "usd" || limitType === "tokens";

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
    if (limitType === "usd" && usdLimit === "") throw new Error("Enter a USD amount.");
    if (limitType === "tokens" && tokenLimit === "") throw new Error("Enter a token amount.");
    if (limitType === "provider" && Object.values(providerLimits).some(value => value === "")) {
      throw new Error("Enter a percentage for every selected provider.");
    }
    let quotaWindowHours = null;
    if (hasLocalLimit && quotaPeriod === "custom") {
      const amount = Number(quotaInterval.amount);
      if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("Enter a whole number greater than zero for the reset interval.");
      quotaWindowHours = amount * QUOTA_WINDOW_UNITS.find(unit => unit.value === quotaInterval.unit).hours;
    }
    const quota = readKeyQuota({
      monthlyCostLimitUsd: limitType === "usd" ? Number(usdLimit) : null,
      monthlyTokenLimit: limitType === "tokens" ? Number(tokenLimit) : null,
      providerUsageLimits: limitType === "provider" ? Object.fromEntries(
        Object.entries(providerLimits).map(([provider, value]) => [provider, Number(value)])
      ) : null,
      quotaWindowHours,
    });
    return { access, modelBudgets, ...quota };
  }

  const revision = JSON.stringify([mode, entries, limitType, usdLimit, tokenLimit, quotaPeriod, quotaInterval, providerLimits, budgets, target]);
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
  const availableProviders = PROVIDER_USAGE_OPTIONS.filter(({ value }) => !Object.hasOwn(providerLimits, value));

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
        <Select label="Key-wide limit" aria-label="Key-wide limit" options={LIMIT_OPTIONS}
          value={limitType} onChange={event => setLimitType(event.target.value)} />
        {limitType === "usd" && (
          <Input id="key-monthly-usd" label="Limit (USD)" type="number" min="0" step="any" required
            value={usdLimit} onChange={event => setUsdLimit(event.target.value)} />
        )}
        {limitType === "tokens" && (
          <Input id="key-monthly-tokens" label="Limit (tokens)" type="number" min="0" step="1" required
            value={tokenLimit} onChange={event => setTokenLimit(event.target.value)}
            hint="Counts input and output tokens." />
        )}
        {hasLocalLimit && (
          <Select label="Quota period" aria-label="Quota period" options={QUOTA_PERIOD_OPTIONS}
            value={quotaPeriod} onChange={event => setQuotaPeriod(event.target.value)}
            hint={quotaPeriod === "monthly" ? "Resets on the first of each month at 00:00 UTC." : "A new interval starts when you save."} />
        )}
        {hasLocalLimit && quotaPeriod === "custom" && (
          <div className="grid grid-cols-2 gap-2">
            <Input id="key-quota-interval" label="Reset every" type="number" min="1" step="1" required
              value={quotaInterval.amount} onChange={event => setQuotaInterval({ ...quotaInterval, amount: event.target.value })} />
            <Select label="Time unit" aria-label="Time unit" options={QUOTA_WINDOW_UNITS}
              value={quotaInterval.unit} onChange={event => setQuotaInterval({ ...quotaInterval, unit: event.target.value })} />
          </div>
        )}
        {limitType === "provider" && (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">Account usage thresholds</legend>
            <p className="text-xs text-text-muted">
              A threshold counts all activity on each connected account. Requests stop when an applicable quota window reaches the threshold.
            </p>
            {Object.entries(providerLimits).map(([provider, percent]) => {
              const label = PROVIDER_USAGE_LABELS[provider] || provider;
              return (
                <div key={provider} className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
                  <Input id={`key-provider-${provider}`} label={`${label} (%)`} type="number" min="0" max="100" step="any"
                    value={percent} placeholder="50"
                    onChange={event => setProviderLimits(values => ({ ...values, [provider]: event.target.value }))} />
                  <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${label} threshold`}
                    onClick={() => setProviderLimits(values => Object.fromEntries(
                      Object.entries(values).filter(([id]) => id !== provider)
                    ))}>Remove</Button>
                </div>
              );
            })}
            {availableProviders.length > 0 && (
              <Select aria-label="Add provider" placeholder="Add provider" value="" options={availableProviders}
                onChange={event => {
                  const provider = event.target.value;
                  setProviderLimits(values => ({ ...values, [provider]: "" }));
                }} />
            )}
          </fieldset>
        )}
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
              {!preview.reason && preview.targets?.map(({ path, target: id, status, via, usageThreshold }, i) => (
                <p key={i} className="break-all text-xs text-text-muted">
                  {via && `(${via}) `}{path.join(" / ")}{path.at(-1) !== id && ` → ${id}`} · {status}
                  {usageThreshold != null && ` · ${usageThreshold}% threshold checked at dispatch`}
                </p>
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
