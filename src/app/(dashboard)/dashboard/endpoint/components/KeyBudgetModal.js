"use client";

import { useState } from "react";
import { Button, Input, Modal } from "@/shared/components";

export default function KeyBudgetModal({ apiKey, onClose, onSaved }) {
  const [name, setName] = useState("");
  const [limit, setLimit] = useState(apiKey.monthlyCostLimitUsd ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const editing = Boolean(apiKey.id);

  async function submit(event) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const body = { monthlyCostLimitUsd: limit === "" ? null : Number(limit) };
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

  return (
    <Modal isOpen title={editing ? `Monthly limit for ${apiKey.name}` : "Create API Key"} onClose={() => !saving && onClose()}>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        {!editing && (
          <Input id="key-name" label="Key Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Production Key" />
        )}
        <Input
          id="key-monthly-limit" label="Monthly API Cost limit (USD)" type="number" min="0" step="any"
          value={limit} onChange={(e) => setLimit(e.target.value)} placeholder="Unlimited"
          hint="Leave blank to use only account limits. The allowance resets on the first of each month at 00:00 UTC."
        />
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
