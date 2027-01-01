"use client";

import { appFetch } from "@/lib/config/base-path";
import type { DatasourceLimits } from "@/lib/limits";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ADMIN_SUBTAB_LIST_CLASS, ADMIN_SUBTAB_TRIGGER_CLASS } from "@/lib/ui/admin-tabs";
import { AdminSectionHeader } from "@/components/admin/AdminSectionHeader";
import { PrincipalPicker } from "@/components/admin/PrincipalPicker";
import { useEnvironments } from "@/hooks/use-environments";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ConnectionModal } from "@/components/ConnectionModal";
import { getDBConfig } from "@/lib/db-ui-config";
import {
  type ConnectionEnvironment,
  type Environment,
  environmentOf as environmentDefinitionOf,
  type DatabaseConnection,
  type DatabaseType,
  ENVIRONMENT_ORDER,
} from "@/lib/types";
import { Database, FileCode2, KeyRound, Pencil, Plus, RefreshCw, Trash2, TriangleAlert, X } from "lucide-react";
import type { ObjectRule } from "@/lib/objects/rules";
import { ProvisionAccountSheet } from "@/components/admin/ProvisionAccountSheet";
import { canProvisionAccount } from "@/lib/provisioning/engines";
import { toast } from "sonner";

/**
 * Shared datasources (docs/CONTEXT.md §4.1 step B): what an administrator declares once so
 * that everyone the roles name can open it. Grouped by ENVIRONMENT, because that is how an
 * operator thinks about a fleet - production is the list you read twice - and the seed
 * YAML's datasources are listed alongside the runtime ones, read-only, so this page shows
 * every shared datasource there is rather than only the ones it can edit.
 *
 * The editor is the connection modal the studio already has, with two things added around
 * it: who may open the datasource (roles) and, when editing, what the server holds for the
 * secret it never sends back. The modal tests the connection before it saves, and the
 * server resolves a `${ENV_VAR}` reference in that test, so a datasource can be saved with
 * the reference and never carry the value through the browser.
 */

type Role = "admin" | "user";
const ROLE_LABELS: Record<Role, string> = { admin: "Administrators", user: "Users" };

/**
 * Who may WRITE, as the editor offers it (docs/CONTEXT.md §4.4): everyone who can open
 * (no `writeRoles`), administrators only, or nobody. A rule the API or the seed file wrote
 * in another shape is shown as "custom" and kept as it is on save.
 */
type WriteMode = "open" | "admin" | "none" | "custom";
const WRITE_MODE_LABELS: Record<WriteMode, string> = {
  open: "Everyone who can open it",
  admin: "Administrators only",
  none: "Nobody - read-only datasource",
  custom: "Custom rule (kept as declared)",
};

export function writeModeOf(writeRoles: string[] | undefined): WriteMode {
  if (writeRoles === undefined) return "open";
  if (writeRoles.length === 0) return "none";
  if (writeRoles.length === 1 && writeRoles[0] === "admin") return "admin";
  return "custom";
}

/** The `group:<name>` principals of a rule, as the names the operator typed. */
export function groupNamesOf(rule: readonly string[]): string[] {
  return rule.filter((r) => r.startsWith("group:")).map((r) => r.slice("group:".length));
}

/** Comma- or space-separated group names, as principals; empty and duplicate names dropped. */
export function parseGroupNames(input: string): string[] {
  return [
    ...new Set(
      input
        .split(/[\s,]+/)
        .map((g) => g.trim())
        .filter(Boolean),
    ),
  ].map((g) => `group:${g}`);
}

/** The tab's title: the built-ins by the word they always had, a declared one by its label. */
const BUILTIN_TITLES: Record<string, string> = {
  production: "Production",
  staging: "Staging",
  development: "Development",
  local: "Local",
  other: "Other",
};

export function environmentTitle(environment: Environment): string {
  return BUILTIN_TITLES[environment.id] ?? (environment.label || environment.id);
}

interface StoreRow {
  source: "store";
  id: string;
  name: string;
  type: DatabaseType;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  environment?: ConnectionEnvironment;
  group?: string;
  color?: string;
  roles: string[];
  writeRoles?: string[];
  writeApproval?: boolean;
  approvalsRequired?: number;
  approverRoles?: string[];
  sshProfile?: string;
  limits?: DatasourceLimits;
  /** `false` when dangerous statements run without a reviewer (§4.15); on when absent. */
  guardrails?: boolean;
  requireTicket?: boolean;
  exportRoles?: string[];
  /** Which objects each person sees and may name (§4.56). */
  objects?: ObjectRule[];
  ssl?: DatabaseConnection["ssl"];
  serviceName?: string;
  instanceName?: string;
  localDataCenter?: string;
  authSource?: string;
  region?: string;
  workgroup?: string;
  outputLocation?: string;
  schema?: string;
  skipObjectScan?: boolean;
  /** A virtual datasource's members (§4.44). */
  members?: string[];
  hasPassword: boolean;
  passwordEnv?: string;
  passwordVault?: string;
  hasConnectionString: boolean;
  updatedAt: string;
  updatedBy: string;
}

interface ConfigRow {
  source: "config";
  id: string;
  name: string;
  type: DatabaseType;
  environment?: ConnectionEnvironment;
  members?: string[];
  group?: string;
  roles: string[];
  writeRoles?: string[];
  writeApproval?: boolean;
  approvalsRequired?: number;
  approverRoles?: string[];
  sshProfile?: string;
  limits?: DatasourceLimits;
  /** `false` when dangerous statements run without a reviewer (§4.15); on when absent. */
  guardrails?: boolean;
  requireTicket?: boolean;
  exportRoles?: string[];
  /** Which objects each person sees and may name (§4.56). */
  objects?: ObjectRule[];
}

type Row = StoreRow | ConfigRow;

interface SshProfileOption {
  id: string;
  name: string;
  host: string;
  username: string;
}

interface ListResponse {
  available: boolean;
  datasources: StoreRow[];
  declared: ConfigRow[];
}

/** The id a new datasource gets from its name: the seed schema's `[a-z0-9-]` shape. */
export function slugifyDatasourceId(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/**
 * The id a NEW datasource gets: the slug of its name, and when that id is already taken - the
 * same application in another environment, `smb` in production and `smb` in staging - the
 * environment is appended, then a counter. The id is a key everywhere (`seed:<id>`, the
 * Vault path, the audit target), so it must stay unique across environments; the name is
 * what people read, and it may repeat.
 */
export function uniqueDatasourceId(name: string, environment: string | undefined, taken: readonly string[]): string {
  const base = slugifyDatasourceId(name);
  if (base === "" || !taken.includes(base)) return base;
  const withEnvironment = slugifyDatasourceId(`${base}-${environment ?? "other"}`);
  if (!taken.includes(withEnvironment)) return withEnvironment;
  for (let n = 2; n < 100; n += 1) {
    const candidate = slugifyDatasourceId(`${withEnvironment}-${n}`);
    if (!taken.includes(candidate)) return candidate;
  }
  return withEnvironment;
}

/** What the API stores, from what the modal built: the connection fields the seed schema knows. */
export function toDatasourcePayload(
  conn: DatabaseConnection,
  id: string,
  roles: string[],
  writeRoles: string[] | undefined,
  writeApproval = false,
  limits: DatasourceLimits = {},
  requireTicket = false,
  exportRoles: string[] | undefined = undefined,
  twoReviewers = false,
  approverRoles: string[] | undefined = undefined,
  objects: ObjectRule[] | undefined = undefined,
  guardrails = true,
) {
  // The editor's own timeout field is the datasource's timeout limit (§4.16).
  const merged: DatasourceLimits = {
    ...limits,
    ...(conn.queryTimeout !== undefined ? { queryTimeoutMs: conn.queryTimeout } : {}),
  };
  return {
    id,
    name: conn.name,
    type: conn.type,
    host: conn.host,
    port: conn.port,
    database: conn.database,
    user: conn.user,
    password: conn.password,
    connectionString: conn.connectionString,
    environment: conn.environment,
    ssl: conn.ssl,
    serviceName: conn.serviceName,
    instanceName: conn.instanceName,
    localDataCenter: conn.localDataCenter,
    authSource: conn.authSource,
    region: conn.region,
    workgroup: conn.workgroup,
    outputLocation: conn.outputLocation,
    schema: conn.schema,
    skipObjectScan: conn.skipObjectScan,
    ...(conn.sshProfile ? { sshProfile: conn.sshProfile } : {}),
    // A virtual datasource (§4.44) carries its members and nothing addressable; the server
    // refuses a host, credential or SSL on it, and the form writes none.
    ...(conn.type === "virtual" ? { members: conn.members ?? [] } : {}),
    roles,
    ...(writeRoles !== undefined ? { writeRoles } : {}),
    ...(writeApproval ? { writeApproval: true } : {}),
    ...(Object.keys(merged).length > 0 ? { limits: merged } : {}),
    // On unless `false` (§4.15), so only the opt-out travels. The PUT replaces the record:
    // a form that did not send it would turn the guardrails back on at the next edit.
    ...(guardrails ? {} : { guardrails: false }),
    ...(requireTicket ? { requireTicket: true } : {}),
    ...(exportRoles !== undefined ? { exportRoles } : {}),
    ...(writeApproval && twoReviewers ? { approvalsRequired: 2 } : {}),
    ...(approverRoles !== undefined ? { approverRoles } : {}),
    // The object rules (§4.56): only when there is one, so a cleared list means no rule.
    ...(objects !== undefined && objects.length > 0 ? { objects } : {}),
  };
}

/** One rule as the form edits it: keyed for React, and possibly still blank. */
export interface ObjectRuleDraft {
  key: number;
  match: string;
  roles: string[];
}

/**
 * The rules the form saves, or an error naming what is missing: a blank row is dropped, a
 * pattern with nobody to see it is a mistake rather than a rule, and a pattern with a
 * space or a comma would not match anything the server lists.
 */
export function objectRulesOf(drafts: readonly ObjectRuleDraft[]): { rules: ObjectRule[] } | { error: string } {
  const rules: ObjectRule[] = [];
  for (const draft of drafts) {
    const match = draft.match.trim();
    if (match === "" && draft.roles.length === 0) continue;
    if (match === "") return { error: "An object rule needs a name pattern." };
    if (/[\s,]/.test(match) || match.length > 200) {
      return { error: `"${match}" is not a pattern: no spaces or commas, at most 200 characters.` };
    }
    if (draft.roles.length === 0) return { error: `The rule "${match}" names nobody who sees it.` };
    rules.push({ match, roles: draft.roles });
  }
  return { rules };
}

/**
 * The export rule as typed (docs/CONTEXT.md §4.22): blank is the environment's default
 * (absent), `nobody` is `[]`, otherwise principals separated by commas.
 */
export function parseExportRoles(text: string): string[] | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (trimmed.toLowerCase() === "nobody") return [];
  return [
    ...new Set(
      trimmed
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

export function exportRolesText(exportRoles: string[] | undefined): string {
  if (exportRoles === undefined) return "";
  return exportRoles.length === 0 ? "nobody" : exportRoles.join(", ");
}

/** The two typed limits as the API's shape; blank or not a positive whole number means no cap. */
export function limitsOf(maxRows: string, maxConcurrent: string): DatasourceLimits {
  const positive = (text: string) => {
    const n = Number(text.trim());
    return text.trim() !== "" && Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const rows = positive(maxRows);
  const concurrent = positive(maxConcurrent);
  return {
    ...(rows !== undefined ? { maxRows: rows } : {}),
    ...(concurrent !== undefined ? { maxConcurrent: concurrent } : {}),
  };
}

function rolesOf(row: Row): Role[] {
  return row.roles.includes("*")
    ? ["admin", "user"]
    : (row.roles.filter((r) => r === "admin" || r === "user") as Role[]);
}

function environmentOf(row: Row): ConnectionEnvironment {
  return row.environment ?? "other";
}

/** Rows shown per environment before "Show more" is asked for. */
export const PAGE_SIZE = 25;

/** Whether a row is what the filter names: its name, id, host, database or a member's id. */
export function rowMatches(row: Row, filter: string): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    row.name,
    row.id,
    row.source === "store" ? row.host : undefined,
    row.source === "store" ? row.database : undefined,
    ...(row.members ?? []),
  ];
  return haystack.some((v) => typeof v === "string" && v.toLowerCase().includes(needle));
}

/** A store row as the modal edits it. The password is never known here; blank keeps the stored one. */
function toEditConnection(row: StoreRow): DatabaseConnection {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    host: row.host,
    port: row.port,
    database: row.database,
    user: row.user,
    password: "",
    environment: row.environment,
    color: row.color,
    group: row.group,
    sshProfile: row.sshProfile,
    queryTimeout: row.limits?.queryTimeoutMs,
    ssl: row.ssl,
    serviceName: row.serviceName,
    instanceName: row.instanceName,
    localDataCenter: row.localDataCenter,
    authSource: row.authSource,
    region: row.region,
    workgroup: row.workgroup,
    outputLocation: row.outputLocation,
    schema: row.schema,
    skipObjectScan: row.skipObjectScan,
    members: row.members,
    createdAt: new Date(0),
    managed: true,
    seedId: row.id,
  };
}

/** The profiles the editor may reference (docs/CONTEXT.md §4.9); a failed read leaves the select empty, never the page. */
async function fetchSshProfiles(): Promise<SshProfileOption[]> {
  const res = await appFetch("/api/admin/ssh-profiles");
  if (!res.ok) return [];
  const body = (await res.json()) as { profiles?: SshProfileOption[] };
  return body.profiles ?? [];
}

async function fetchDatasources(): Promise<ListResponse> {
  const res = await appFetch("/api/admin/datasources");
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
  return (await res.json()) as ListResponse;
}

function EnvironmentDot({ color }: { color: string }) {
  return <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: color }} />;
}

export function DatasourcesTab() {
  const [loading, setLoading] = useState(true);
  const [available, setAvailable] = useState(true);
  const [rows, setRows] = useState<Row[]>([]);
  const [editing, setEditing] = useState<StoreRow | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [roles, setRoles] = useState<Role[]>(["admin", "user"]);
  const [openPrincipals, setOpenPrincipals] = useState<string[]>([]);
  const [approverRoles, setApproverRoles] = useState<string[]>([]);
  const [writeMode, setWriteMode] = useState<WriteMode>("open");
  const [writeApproval, setWriteApproval] = useState(false);
  const [twoReviewers, setTwoReviewers] = useState(false);
  const [guardrails, setGuardrails] = useState(true);
  const [requireTicket, setRequireTicket] = useState(false);
  const [exportPrincipals, setExportPrincipals] = useState<string[]>([]);
  const [exportNobody, setExportNobody] = useState(false);
  const [objectRules, setObjectRules] = useState<ObjectRuleDraft[]>([]);
  const [nextRuleKey, setNextRuleKey] = useState(0);
  const [maxRows, setMaxRows] = useState("");
  const [maxConcurrent, setMaxConcurrent] = useState("");
  const [pendingDelete, setPendingDelete] = useState<StoreRow | null>(null);
  // The datasource whose account is being provisioned (docs/CONTEXT.md §4.54).
  const [provisioning, setProvisioning] = useState<{ id: string; name: string; type: string } | null>(null);
  const [sshProfiles, setSshProfiles] = useState<SshProfileOption[]>([]);

  const applyListing = useCallback((body: ListResponse) => {
    setAvailable(body.available);
    setRows([...body.datasources, ...body.declared]);
  }, []);

  /**
   * Reads the list. The loading flag is raised by whoever asks for a read - the initial
   * state for the first one, the Refresh handler for a later one - and lowered when the
   * answer lands, so nothing here writes state synchronously from the mount effect.
   */
  const load = useCallback(
    () =>
      Promise.all([fetchDatasources(), fetchSshProfiles().catch(() => [] as SshProfileOption[])])
        .then(([listing, profiles]) => {
          applyListing(listing);
          setSshProfiles(profiles);
        })
        .catch((error: unknown) => {
          toast.error(`Could not load datasources: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => setLoading(false)),
    [applyListing],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = () => {
    setLoading(true);
    void load();
  };

  const environments = useEnvironments();
  // A fleet of a hundred datasources is read one environment at a time and, inside one, a
  // page at a time: PAGE_SIZE rows, then as many more as are asked for, and a filter over
  // what a person knows a datasource by - its name, id, host, database or members.
  const [filter, setFilter] = useState("");
  const [shown, setShown] = useState<Record<string, number>>({});
  const groups = useMemo(() => {
    const byEnvironment = new Map<ConnectionEnvironment, Row[]>();
    for (const row of rows) {
      const env = environmentOf(row);
      byEnvironment.set(env, [...(byEnvironment.get(env) ?? []), row]);
    }
    return [...byEnvironment.keys()]
      .map((id) => environmentDefinitionOf(environments, id))
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map((definition) => ({
        environment: definition.id,
        definition,
        rows: byEnvironment.get(definition.id)!.sort((a, b) => a.name.localeCompare(b.name)),
      }));
  }, [rows, environments]);

  // The tab the operator picked; when a reload leaves that environment empty, the first one.
  const [selectedEnvironment, setSelectedEnvironment] = useState<ConnectionEnvironment | null>(null);
  const activeEnvironment =
    groups.find((group) => group.environment === selectedEnvironment)?.environment ?? groups[0]?.environment;

  const openCreate = () => {
    setEditing(null);
    setRoles(["admin", "user"]);
    setWriteMode("open");
    setWriteApproval(false);
    setGuardrails(true);
    setRequireTicket(false);
    setExportPrincipals([]);
    setExportNobody(false);
    setObjectRules([]);
    setOpenPrincipals([]);
    setApproverRoles([]);
    setMaxRows("");
    setMaxConcurrent("");
    setModalOpen(true);
  };

  const openEdit = (row: StoreRow) => {
    setEditing(row);
    setRoles(rolesOf(row));
    setWriteMode(writeModeOf(row.writeRoles));
    setWriteApproval(row.writeApproval === true);
    setTwoReviewers(row.approvalsRequired === 2);
    setGuardrails(row.guardrails !== false);
    setRequireTicket(row.requireTicket === true);
    setExportNobody(row.exportRoles !== undefined && row.exportRoles.length === 0);
    setExportPrincipals(row.exportRoles ?? []);
    setObjectRules((row.objects ?? []).map((rule, key) => ({ key, match: rule.match, roles: [...rule.roles] })));
    setNextRuleKey((row.objects ?? []).length);
    setOpenPrincipals(row.roles.filter((r) => r.startsWith("group:") || r.startsWith("role:")));
    setApproverRoles(row.approverRoles ?? []);
    setMaxRows(row.limits?.maxRows?.toString() ?? "");
    setMaxConcurrent(row.limits?.maxConcurrent?.toString() ?? "");
    setModalOpen(true);
  };

  const closeModal = () => {
    setModalOpen(false);
    setEditing(null);
  };

  const toggleRole = (role: Role, checked: boolean) => {
    setRoles((prev) => (checked ? [...new Set([...prev, role])] : prev.filter((r) => r !== role)));
  };

  /**
   * Called by the modal AFTER the connection test passed. The modal has no notion of roles or
   * of the id, so both are added here; the id of a new datasource is derived from its name.
   */
  const save = async (conn: DatabaseConnection) => {
    const openRule: string[] = [...roles, ...openPrincipals];
    if (openRule.length === 0) {
      toast.error("Choose at least one role or group that may open this datasource.");
      return;
    }
    const writeRule: string[] | undefined =
      writeMode === "open"
        ? undefined
        : writeMode === "admin"
          ? ["admin"]
          : writeMode === "none"
            ? []
            : editing?.writeRoles;
    const id = editing
      ? editing.id
      : uniqueDatasourceId(
          conn.name,
          conn.environment,
          rows.map((row) => row.id),
        );
    if (!id) {
      toast.error("The name must contain at least one letter or digit.");
      return;
    }
    const rules = objectRulesOf(objectRules);
    if ("error" in rules) {
      toast.error(rules.error);
      return;
    }
    const payload = toDatasourcePayload(
      conn,
      id,
      openRule,
      writeRule,
      writeApproval,
      limitsOf(maxRows, maxConcurrent),
      requireTicket,
      exportNobody ? [] : exportPrincipals.length > 0 ? exportPrincipals : undefined,
      twoReviewers,
      writeApproval && approverRoles.length > 0 ? approverRoles : undefined,
      conn.type === "virtual" ? undefined : rules.rules,
      guardrails,
    );
    try {
      const res = await appFetch(
        editing ? `/api/admin/datasources/${encodeURIComponent(id)}` : "/api/admin/datasources",
        {
          method: editing ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      toast.success(
        editing
          ? `Datasource "${conn.name}" updated`
          : id === slugifyDatasourceId(conn.name)
            ? `Datasource "${conn.name}" created`
            : `Datasource "${conn.name}" created as ${id}`,
      );
      closeModal();
      await load();
    } catch (error) {
      toast.error(`Could not save datasource: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const remove = async (row: StoreRow) => {
    try {
      const res = await appFetch(`/api/admin/datasources/${encodeURIComponent(row.id)}`, { method: "DELETE" });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      toast.success(`Datasource "${row.name}" deleted`);
      await load();
    } catch (error) {
      toast.error(`Could not delete datasource: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setPendingDelete(null);
    }
  };

  const secretNote = editing
    ? editing.passwordEnv
      ? `The stored password references \${${editing.passwordEnv}} on the server. Leave the password blank to keep it.`
      : editing.passwordVault
        ? `The password is obtained from Vault (${editing.passwordVault}) when the datasource is opened. Leave it blank to keep that.`
        : editing.hasPassword || editing.hasConnectionString
          ? "A credential is stored on the server and is never shown here. Leave the password blank to keep it."
          : "No credential is stored yet."
    : "Type the password, a ${ENV_VAR} reference to a secret the server holds, or a vault:kv:… / vault:db:… reference. It is tested before it is saved.";

  const sharingFields = (
    <div className="mb-6 rounded-xl border border-hairline bg-panel p-4 space-y-3" data-testid="datasource-sharing">
      <p className="text-xs font-medium text-fg-secondary">Who may open this datasource</p>
      <div className="flex flex-wrap gap-4">
        {(Object.keys(ROLE_LABELS) as Role[]).map((role) => (
          <Label key={role} className="flex items-center gap-2 text-xs text-fg-tertiary cursor-pointer">
            <Checkbox
              checked={roles.includes(role)}
              onCheckedChange={(checked) => toggleRole(role, checked === true)}
              aria-label={ROLE_LABELS[role]}
            />
            {ROLE_LABELS[role]}
          </Label>
        ))}
      </div>
      <div className="space-y-1.5">
        <Label className="text-xs text-fg-tertiary">Groups and named roles that may also open it</Label>
        {/* docs/CONTEXT.md §4.37: picked from what the deployment knows, or typed once. */}
        <PrincipalPicker
          value={openPrincipals}
          onChange={setOpenPrincipals}
          kinds={["group", "named"]}
          placeholder="Add group or role"
          idPrefix="open"
          label="Add a group or role that may open"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="datasource-write-mode" className="text-xs text-fg-tertiary">
          Who may write
        </Label>
        <select
          id="datasource-write-mode"
          value={writeMode}
          onChange={(e) => setWriteMode(e.target.value as WriteMode)}
          className="h-8 w-full rounded-md border border-hairline-strong bg-panel px-2 text-xs text-fg-secondary"
        >
          {(Object.keys(WRITE_MODE_LABELS) as WriteMode[])
            .filter((mode) => mode !== "custom" || writeMode === "custom")
            .map((mode) => (
              <option key={mode} value={mode}>
                {WRITE_MODE_LABELS[mode]}
              </option>
            ))}
        </select>
      </div>
      <Label className="flex items-center gap-2 text-xs text-fg-tertiary cursor-pointer">
        <Checkbox
          checked={writeApproval}
          onCheckedChange={(checked) => setWriteApproval(checked === true)}
          aria-label="Writes need approval"
        />
        Writes need approval: a writing statement runs only inside a window a reviewer opened (administrators review
        unless the seed file names approvers)
      </Label>
      {writeApproval && (
        <div className="space-y-1.5 ml-6">
          <Label className="text-xs text-fg-tertiary">Who reviews (administrators when blank)</Label>
          <PrincipalPicker
            value={approverRoles}
            onChange={setApproverRoles}
            kinds={["role", "named", "group", "user"]}
            placeholder="Add reviewer"
            idPrefix="approvers"
            label="Add a reviewer principal"
          />
        </div>
      )}
      {/* docs/CONTEXT.md §4.28: production-grade changes want two distinct reviewers. */}
      {writeApproval && (
        <Label className="flex items-start gap-2 text-xs text-fg-tertiary cursor-pointer ml-6">
          <Checkbox
            checked={twoReviewers}
            onCheckedChange={(checked) => setTwoReviewers(checked === true)}
            aria-label="Two reviewers"
          />
          Two reviewers: a write runs only after two distinct reviewers approved it
        </Label>
      )}
      {/* docs/CONTEXT.md §4.15: on for every datasource; a scratch or staging one may opt out. */}
      <Label className="flex items-start gap-2 text-xs text-fg-tertiary cursor-pointer">
        <Checkbox
          checked={guardrails}
          onCheckedChange={(checked) => setGuardrails(checked === true)}
          aria-label="Dangerous statements need approval"
        />
        Dangerous statements need approval: any DELETE, an UPDATE of every row, DROP, TRUNCATE and changes to users or
        privileges wait for a reviewer, even when other writes do not
      </Label>
      {/* docs/CONTEXT.md §4.18: the audit line of a write joins the change that asked for it. */}
      <Label className="flex items-start gap-2 text-xs text-fg-tertiary cursor-pointer">
        <Checkbox
          checked={requireTicket}
          onCheckedChange={(checked) => setRequireTicket(checked === true)}
          aria-label="Writes need a ticket"
        />
        Writes need a ticket: a writing statement is refused unless the tab names a ticket or incident reference
      </Label>
      {/* docs/CONTEXT.md §4.22: who may take a result out as a file. */}
      <div className="space-y-1.5">
        <Label className="text-xs text-fg-tertiary">
          Who may export results (blank: everyone who can open, nobody on production)
        </Label>
        <Label className="flex items-center gap-2 text-xs text-fg-tertiary cursor-pointer">
          <Checkbox
            checked={exportNobody}
            onCheckedChange={(checked) => setExportNobody(checked === true)}
            aria-label="Nobody may export"
          />
          Nobody may export
        </Label>
        {!exportNobody && (
          <PrincipalPicker
            value={exportPrincipals}
            onChange={setExportPrincipals}
            kinds={["wildcard", "role", "named", "group", "user"]}
            placeholder="Add exporter"
            idPrefix="export"
            label="Add a principal that may export"
          />
        )}
      </div>
      {/* docs/CONTEXT.md §4.56: which objects each person sees and may name. Not on a virtual
          datasource, whose members carry their own (and are refused with any). */}
      {editing?.type !== "virtual" && (
        <div className="space-y-1.5" data-testid="datasource-objects">
          <Label className="text-xs text-fg-tertiary">
            Which objects each person sees (blank: every object; administrators always see all)
          </Label>
          {objectRules.map((rule, index) => (
            <div key={rule.key} className="flex items-start gap-2" data-testid={`object-rule-${index}`}>
              <Input
                id={`object-rule-${rule.key}-match`}
                aria-label="Object name pattern"
                placeholder="apim-* or public.orders"
                value={rule.match}
                className="w-44 h-8 text-xs"
                onChange={(e) =>
                  setObjectRules((current) =>
                    current.map((r) => (r.key === rule.key ? { ...r, match: e.target.value } : r)),
                  )
                }
              />
              <div className="flex-1">
                <PrincipalPicker
                  value={rule.roles}
                  onChange={(roles) =>
                    setObjectRules((current) => current.map((r) => (r.key === rule.key ? { ...r, roles } : r)))
                  }
                  kinds={["wildcard", "role", "named", "group", "user"]}
                  placeholder="Who sees them"
                  idPrefix={`object-rule-${rule.key}`}
                  label="Add a principal that sees these objects"
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                aria-label="Remove object rule"
                onClick={() => setObjectRules((current) => current.filter((r) => r.key !== rule.key))}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="object-rule-add"
            onClick={() => {
              setObjectRules((current) => [...current, { key: nextRuleKey, match: "", roles: [] }]);
              setNextRuleKey((key) => key + 1);
            }}
          >
            <Plus className="h-3.5 w-3.5 mr-1" />
            Add object rule
          </Button>
          <p className="text-[11px] text-fg-tertiary">
            A pattern matches an object&apos;s dotted path (public.orders, logs-2026.*), with * for any run of
            characters and ? for one; a pattern with no dot matches the relation&apos;s name in any schema. With any
            rule, a person sees only what the rules they hold match, and a statement naming anything else is refused
            on SQL engines; on MongoDB and Redis the rules filter the tree only.
          </p>
        </div>
      )}
      {/* docs/CONTEXT.md §4.16: what one statement may return and how many a person may run at once. */}
      <div className="grid grid-cols-2 gap-3" data-testid="datasource-limits">
        <div className="space-y-1">
          <Label htmlFor="limit-max-rows" className="text-xs text-fg-tertiary">
            Rows per statement, at most
          </Label>
          <Input
            id="limit-max-rows"
            inputMode="numeric"
            value={maxRows}
            onChange={(e) => setMaxRows(e.target.value)}
            placeholder="no cap"
            className="h-8 text-xs font-mono bg-panel border-hairline-strong"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="limit-max-concurrent" className="text-xs text-fg-tertiary">
            Running statements per person, at most
          </Label>
          <Input
            id="limit-max-concurrent"
            inputMode="numeric"
            value={maxConcurrent}
            onChange={(e) => setMaxConcurrent(e.target.value)}
            placeholder="no cap"
            className="h-8 text-xs font-mono bg-panel border-hairline-strong"
          />
        </div>
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      <AdminSectionHeader
        icon={Database}
        title="Shared datasources"
        description="Declared once, opened by everyone the roles name. One tab per environment."
        actions={
          <>
            <Button variant="ghost" size="sm" className="h-8 text-xs gap-2" onClick={refresh} disabled={loading}>
              <RefreshCw className="h-3 w-3" /> Refresh
            </Button>
            <Button
              size="sm"
              className="h-8 text-xs gap-2 bg-brand-solid hover:bg-brand-solid-hover text-white"
              onClick={openCreate}
              disabled={!available}
            >
              <Plus className="h-3 w-3" /> New datasource
            </Button>
          </>
        }
      />

      {!available && (
        <output className="flex items-start gap-3 rounded-xl border border-warning-tint/20 bg-warning-tint/5 p-4 text-xs text-warning">
          <TriangleAlert className="h-4 w-4 shrink-0" />
          <p className="leading-relaxed">
            Creating datasources here needs server storage: set <code>STORAGE_PROVIDER</code> to <code>sqlite</code> or{" "}
            <code>postgres</code>. Datasources declared in the seed file still work and are listed below.
          </p>
        </output>
      )}

      {loading ? (
        <div className="space-y-2" data-testid="datasources-loading">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      ) : groups.length === 0 ? (
        <div className="rounded-xl border border-dashed border-hairline p-8 text-center text-xs text-fg-muted">
          No shared datasources yet. {available ? "Create the first one." : "Declare them in the seed file."}
        </div>
      ) : (
        // One tab per environment that has a datasource: a fleet of a hundred datasources is
        // read one environment at a time, not as one long page.
        <Tabs
          value={activeEnvironment}
          onValueChange={(value) => setSelectedEnvironment(value as ConnectionEnvironment)}
        >
          <TabsList className={ADMIN_SUBTAB_LIST_CLASS}>
            {groups.map((group) => (
              <TabsTrigger
                key={group.environment}
                value={group.environment}
                data-testid={`env-tab-${group.environment}`}
                className={ADMIN_SUBTAB_TRIGGER_CLASS}
              >
                <EnvironmentDot color={group.definition.color} />
                {environmentTitle(group.definition)}
                <span className="font-normal text-fg-muted">({group.rows.length})</span>
              </TabsTrigger>
            ))}
          </TabsList>
          {groups.map((group) => {
            const matching = group.rows.filter((row) => rowMatches(row, filter));
            const limit = shown[group.environment] ?? PAGE_SIZE;
            const visible = matching.slice(0, limit);
            return (
              <TabsContent key={group.environment} value={group.environment} className="mt-4">
                <section className="space-y-2" data-testid={`env-group-${group.environment}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      placeholder="Filter by name, id, host or member…"
                      aria-label="Filter datasources"
                      className="h-8 max-w-xs text-xs"
                    />
                    <span className="text-xs text-fg-muted" data-testid={`env-count-${group.environment}`}>
                      {visible.length} of {matching.length}
                      {filter.trim() ? ` matching, ${group.rows.length} in all` : ""}
                    </span>
                  </div>
                  <div className="rounded-xl border border-hairline overflow-hidden">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="text-xs">Name</TableHead>
                          <TableHead className="text-xs">Engine</TableHead>
                          <TableHead className="text-xs">Target</TableHead>
                          <TableHead className="text-xs">Roles</TableHead>
                          <TableHead className="text-xs">Source</TableHead>
                          <TableHead className="text-xs text-right">Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visible.map((row) => {
                          const engine = getDBConfig(row.type);
                          const Icon = engine.icon;
                          const target =
                            row.source === "store"
                              ? row.type === "virtual"
                                ? (row.members ?? []).join(" + ")
                                : [row.host, row.port, row.database].filter(Boolean).length > 0
                                  ? `${row.host ?? ""}${row.port ? `:${row.port}` : ""}${row.database ? `/${row.database}` : ""}`
                                  : "—"
                              : "declared in seed file";
                          return (
                            <TableRow key={`${row.source}:${row.id}`} data-testid={`datasource-row-${row.id}`}>
                              <TableCell className="text-xs">
                                <div className="font-medium text-fg-secondary">{row.name}</div>
                                <div className="font-mono text-[10px] text-fg-muted">{row.id}</div>
                              </TableCell>
                              <TableCell className="text-xs">
                                <span className="inline-flex items-center gap-1.5">
                                  <Icon className={`h-3.5 w-3.5 ${engine.color}`} aria-hidden="true" />
                                  {engine.label}
                                </span>
                              </TableCell>
                              {/* Cells are nowrap: a long database name (MySQL ones are
                                  generated, 30+ chars) used to push Actions off screen.
                                  Truncate here; the full target stays in the tooltip. */}
                              <TableCell
                                className="text-xs font-mono text-fg-tertiary max-w-[16rem] truncate"
                                title={target}
                              >
                                {target}
                              </TableCell>
                              <TableCell className="text-xs">
                                <div className="flex flex-wrap gap-1">
                                  {rolesOf(row).map((role) => (
                                    <Badge key={role} variant="outline" className="text-[10px]">
                                      {ROLE_LABELS[role]}
                                    </Badge>
                                  ))}
                                  {groupNamesOf(row.roles).map((group) => (
                                    <Badge key={`group:${group}`} variant="outline" className="text-[10px] font-mono">
                                      {group}
                                    </Badge>
                                  ))}
                                  {row.writeRoles !== undefined && (
                                    <Badge
                                      variant="secondary"
                                      className="text-[10px]"
                                      title={row.writeRoles.join(", ") || "nobody"}
                                    >
                                      {writeModeOf(row.writeRoles) === "none" ? "read-only" : "writes restricted"}
                                    </Badge>
                                  )}
                                  {row.sshProfile && (
                                    <Badge
                                      variant="outline"
                                      className="text-[10px] font-mono"
                                      title="Reached through an SSH profile"
                                    >
                                      ssh:{row.sshProfile}
                                    </Badge>
                                  )}
                                  {row.writeApproval && (
                                    <Badge
                                      variant="secondary"
                                      className="text-[10px]"
                                      title="Writes need a reviewer's window"
                                    >
                                      approval
                                    </Badge>
                                  )}
                                  {row.guardrails === false && (
                                    <Badge
                                      variant="outline"
                                      className="text-[10px]"
                                      title="DELETE, DROP, TRUNCATE and privilege changes do not wait for a reviewer"
                                    >
                                      no guardrails
                                    </Badge>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell className="text-xs">
                                {row.source === "config" ? (
                                  <Badge variant="secondary" className="text-[10px] gap-1">
                                    <FileCode2 className="h-3 w-3" /> seed file
                                  </Badge>
                                ) : (
                                  <div className="text-fg-muted" title={`Last change by ${row.updatedBy}`}>
                                    <div>{new Date(row.updatedAt).toLocaleDateString()}</div>
                                    <div className="max-w-[12rem] truncate text-[10px]">{row.updatedBy}</div>
                                  </div>
                                )}
                              </TableCell>
                              <TableCell className="text-right">
                                {row.source === "store" ? (
                                  <div className="flex justify-end gap-1">
                                    {canProvisionAccount(row.type) && (
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        className="h-7 w-7 p-0"
                                        aria-label={`Provision the portal's account on ${row.name}`}
                                        title="The portal's own database account (docs/CONTEXT.md §4.54)"
                                        onClick={() => setProvisioning({ id: row.id, name: row.name, type: row.type })}
                                      >
                                        <KeyRound className="h-3.5 w-3.5" />
                                      </Button>
                                    )}
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 w-7 p-0"
                                      aria-label={`Edit ${row.name}`}
                                      onClick={() => openEdit(row)}
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 w-7 p-0 text-danger hover:text-danger-bright"
                                      aria-label={`Delete ${row.name}`}
                                      onClick={() => setPendingDelete(row)}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                  </div>
                                ) : canProvisionAccount(row.type) ? (
                                  // A seed-file datasource is read-only here, but its account can still be
                                  // provisioned: the password goes to Vault and the report says what to paste.
                                  <div className="flex justify-end items-center gap-1">
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 w-7 p-0"
                                      aria-label={`Provision the portal's account on ${row.name}`}
                                      title="The portal's own database account (docs/CONTEXT.md §4.54)"
                                      onClick={() => setProvisioning({ id: row.id, name: row.name, type: row.type })}
                                    >
                                      <KeyRound className="h-3.5 w-3.5" />
                                    </Button>
                                    <span className="text-[10px] text-fg-muted">read-only</span>
                                  </div>
                                ) : (
                                  <span className="text-[10px] text-fg-muted">read-only</span>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                  {matching.length > visible.length && (
                    <div className="flex justify-center pt-1">
                      <Button
                        variant="outline"
                        size="sm"
                        className="text-xs"
                        onClick={() => setShown((prev) => ({ ...prev, [group.environment]: limit + PAGE_SIZE }))}
                      >
                        Show {Math.min(PAGE_SIZE, matching.length - visible.length)} more
                      </Button>
                    </div>
                  )}
                  {matching.length === 0 && (
                    <p className="text-xs text-fg-muted px-1" data-testid={`env-empty-${group.environment}`}>
                      Nothing here matches the filter.
                    </p>
                  )}
                </section>
              </TabsContent>
            );
          })}
        </Tabs>
      )}

      <ProvisionAccountSheet
        open={provisioning !== null}
        onOpenChange={(next) => {
          if (!next) setProvisioning(null);
        }}
        datasource={provisioning}
        onProvisioned={() => void load()}
      />
      <ConnectionModal
        isOpen={modalOpen}
        onClose={closeModal}
        onConnect={save}
        editConnection={editing ? toEditConnection(editing) : null}
        heading={{
          title: editing ? "Edit datasource" : "New datasource",
          description: editing
            ? "Update the shared datasource. It is tested before the change is saved."
            : "Declare a datasource everyone the roles name can open. It is tested before it is saved.",
        }}
        submitLabel={editing ? "Save datasource" : "Create datasource"}
        sshProfiles={sshProfiles}
        securityFields={sharingFields}
        vaultPicker
        memberCandidates={rows
          .filter((row) => row.type === "postgres" || row.type === "mysql")
          .map((row) => ({ id: row.id, name: row.name, type: row.type, environment: row.environment }))}
        passwordNote={
          <p className="text-xs text-fg-muted leading-relaxed" data-testid="datasource-secret-note">
            {secretNote}
          </p>
        }
      />

      <AlertDialog open={pendingDelete !== null} onOpenChange={(open) => !open && setPendingDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete datasource?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete
                ? `"${pendingDelete.name}" disappears from everyone's list. Nothing is changed on the database itself.`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => pendingDelete && void remove(pendingDelete)}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
