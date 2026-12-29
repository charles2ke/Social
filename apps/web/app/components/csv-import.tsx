"use client";
import { type ChangeEvent, useState } from "react";
import { ApiError, callApi, errorMessage, type RowError, type StoredPost } from "../posts";
import { Snippet } from "./snippet";

type Checked = { name: string; csv: string; valid: number; requiresApproval: boolean };

const columns = "text,platforms,scheduled_for,media_urls,text_linkedin";

/** Checks a CSV file with the API first, then imports it. The API creates every row or none. */
export function CsvImport({ onImported }: { onImported: () => void }) {
  const [checked, setChecked] = useState<Checked | undefined>(undefined);
  const [errors, setErrors] = useState<RowError[]>([]);
  const [message, setMessage] = useState<{ text: string; tone: "error" | "success" } | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    setErrors([]);
    setMessage(undefined);
    try {
      await action();
    } catch (error) {
      setChecked(undefined);
      setErrors((error instanceof ApiError && error.errors) || []);
      setMessage({ text: errorMessage(error), tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Cleared so that picking the same file again, after fixing it, is noticed.
    event.target.value = "";
    if (!file) return;
    setChecked(undefined);
    void attempt(async () => {
      const csv = await file.text();
      setChecked({ name: file.name, csv, ...(await callApi<{ valid: number; requiresApproval: boolean }>("/schedule/bulk", { body: { csv, dryRun: true } })) });
    });
  };

  const importFile = ({ csv }: Checked) =>
    void attempt(async () => {
      const { created, requiresApproval } = await callApi<{ created: StoredPost[]; requiresApproval: boolean }>("/schedule/bulk", { body: { csv } });
      setChecked(undefined);
      setMessage({ text: requiresApproval ? `${created.length} post(s) submitted for approval.` : `${created.length} post(s) scheduled.`, tone: "success" });
      onImported();
    });

  return (
    <section className="card space-y-4" aria-label="Import from CSV">
      <div>
        <h2 className="text-lg font-semibold">Import from CSV</h2>
        <p className="mt-1 text-sm text-ink-muted">
          One post per row, up to 200. Separate several platforms or media URLs with <code className="font-mono text-xs">|</code>, and give{" "}
          <code className="font-mono text-xs">scheduled_for</code> a UTC offset, like <code className="font-mono text-xs">2027-03-01T09:00:00+01:00</code>. The last
          two columns are optional; <code className="font-mono text-xs">text_&lt;platform&gt;</code> replaces the text on one platform.
        </p>
      </div>
      <Snippet>{columns}</Snippet>
      <label className="block text-sm font-medium">
        CSV file
        <input type="file" accept=".csv,text/csv" onChange={choose} disabled={busy} className="field mt-1 font-normal" />
      </label>
      {checked ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>
            {checked.name}: {checked.valid} valid post(s).
          </span>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => importFile(checked)}>
            {checked.requiresApproval ? "Submit all for approval" : "Schedule all"}
          </button>
        </div>
      ) : null}
      <div role="status" aria-live="polite" className="space-y-3">
        {message ? <p className={`text-sm ${message.tone === "error" ? "text-rose-500" : "text-emerald-600"}`}>{message.text}</p> : null}
        {errors.length > 0 ? (
          <div className="max-h-80 overflow-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-ink-muted">
                <tr>
                  <th className="p-2">Line</th>
                  <th className="p-2">Column</th>
                  <th className="p-2">Problem</th>
                </tr>
              </thead>
              <tbody>
                {errors.map((error, index) => (
                  <tr key={index} className="border-t border-edge">
                    <td className="p-2 tabular-nums">{error.row}</td>
                    <td className="p-2 font-mono text-xs">{error.column ?? "—"}</td>
                    <td className="break-words p-2">{error.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </section>
  );
}
