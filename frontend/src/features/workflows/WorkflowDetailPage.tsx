import { Alert, Badge, Button, Group, JsonInput, Skeleton, Stack, Table, Tabs, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router";

import { api, isConflict, unwrap, type Schemas } from "../../api/client";
import { useAuth } from "../../auth/AuthProvider";
import { ErrorAlert } from "../../components/ErrorAlert";
import { JsonView } from "../../components/JsonView";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { formatDate } from "../../lib/format";
import type { CanvasTrigger } from "../canvas/FlowCanvas";
import { DefinitionPreview } from "../canvas/LazyFlowCanvas";
import { RunTable } from "../runs/RunTable";
import { IssuesList } from "./IssuesList";
import { SchedulesTab } from "./SchedulesTab";
import { parseJson, pretty } from "./templates";
import { TriggersTab, triggersQuery } from "./TriggersTab";
import { VersionViewer } from "./VersionViewer";

type DefinitionIn = Schemas["WorkflowDefinition-Input"];
type Detail = Schemas["WorkflowDetail"];

/** Todo lo que puede lanzar el flujo, para dibujarlo como nodos de entrada del lienzo. */
function useCanvasTriggers(wf: Detail): CanvasTrigger[] {
  const { can } = useAuth();
  // Mismas claves que las pestañas: react-query reutiliza la respuesta, no hay peticiones duplicadas.
  const schedules = useQuery({
    queryKey: ["workflow", wf.id, "schedules"],
    queryFn: () => unwrap(api.GET("/api/v1/workflows/{workflow_id}/schedules", { params: { path: { workflow_id: wf.id } } })),
    enabled: can("schedules:manage"),
  });
  const hooks = useQuery({ ...triggersQuery(wf.id), enabled: can("webhooks:manage") });
  const runnable = wf.status === "active" && wf.published !== null;
  return useMemo(
    () => [
      ...(runnable ? [{ id: "manual", label: "Manual", kind: "manual" as const }] : []),
      ...(schedules.data ?? []).filter((s) => s.is_active).map((s) => ({ id: s.id, label: s.name, kind: "cron" as const })),
      ...(hooks.data ?? []).filter((t) => t.is_active).map((t) => ({ id: t.id, label: t.name, kind: "webhook" as const })),
    ],
    [runnable, schedules.data, hooks.data],
  );
}

const revisionOf = (wf: Detail) => `${wf.draft?.id}:${wf.draft?.revision}:${wf.published?.version}`;
const definitionText = (wf: Detail) => {
  const base = wf.draft ?? wf.published;
  return base ? pretty(base.definition) : "";
};

function DefinitionTab({ wf, canWrite }: { wf: Detail; canWrite: boolean }) {
  const queryClient = useQueryClient();
  const triggers = useCanvasTriggers(wf);
  // Lo que se está editando. `wf` se refresca solo y puede traer la revisión de otra persona.
  const [editing, setEditing] = useState(wf);
  const [latest, setLatest] = useState(wf);
  const draft = editing.draft;
  const [text, setText] = useState(definitionText(wf));
  const [issues, setIssues] = useState<Schemas["ValidationIssue"][] | undefined>(draft?.issues);

  const parsed = parseJson(text);
  const dirty = text !== definitionText(editing);
  const load = (next: Detail) => {
    setEditing(next);
    setText(definitionText(next));
    setIssues(next.draft?.issues);
  };
  if (wf !== latest) {
    setLatest(wf);
    // Sin cambios propios se sigue al servidor; con ellos decide la persona (aviso de abajo).
    if (!dirty && revisionOf(wf) !== revisionOf(editing)) load(wf);
  }
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["workflow", wf.id] });

  const save = useMutation({
    mutationFn: (definition: DefinitionIn) =>
      unwrap(
        api.PUT("/api/v1/workflows/{workflow_id}/draft", {
          params: { path: { workflow_id: wf.id } },
          body: { definition, expected_revision: draft?.revision ?? null },
        }),
      ),
    onMutate: () => text,
    onSuccess: async (saved, _definition, sentText) => {
      const next = { ...wf, draft: saved };
      queryClient.setQueryData(["workflow", wf.id], next);
      setEditing(next);
      // Lo escrito mientras se guardaba se conserva.
      setText((current) => (current === sentText ? definitionText(next) : current));
      setIssues(saved.issues);
      notifications.show({ color: "green", message: `Borrador v${saved.version} guardado (revisión ${saved.revision})` });
      await refresh();
    },
    onError: (error) => {
      if (isConflict(error)) void refresh();
    },
  });
  const publish = useMutation({
    mutationFn: (revision: number) =>
      unwrap(
        api.POST("/api/v1/workflows/{workflow_id}/publish", {
          params: { path: { workflow_id: wf.id } },
          body: { expected_revision: revision },
        }),
      ),
    onSuccess: async (version) => {
      notifications.show({ color: "green", message: `Versión ${version.version} publicada` });
      await refresh();
    },
    onError: (error) => {
      if (isConflict(error)) void refresh();
    },
  });
  const validate = useMutation({
    mutationFn: (definition: DefinitionIn) => unwrap(api.POST("/api/v1/workflows/validate", { body: { definition } })),
    onSuccess: (r) => setIssues(r.issues),
  });

  const conflict = dirty && !save.isPending && !publish.isPending && revisionOf(wf) !== revisionOf(editing);
  const resolveConflict = (resolve: (next: Detail) => void) => {
    resolve(wf);
    save.reset();
    publish.reset();
  };

  return (
    <Stack>
      <Group gap="xs">
        {draft ? (
          <Badge variant="light">Borrador v{draft.version} · revisión {draft.revision}</Badge>
        ) : (
          <Badge variant="light" color="green">
            Mostrando la versión publicada v{editing.published?.version}
          </Badge>
        )}
        {draft && dirty && <Badge color="yellow">Cambios sin guardar</Badge>}
      </Group>
      {conflict && (
        <Alert color="orange" title="Otra persona guardó cambios">
          <Text size="sm">
            Lo que has escrito sigue aquí, sin guardar. Si conservas tu texto, al guardarlo sustituirá al de la otra persona.
          </Text>
          <Group gap="xs" mt="xs">
            <Button size="xs" variant="light" onClick={() => resolveConflict(setEditing)}>
              Conservar mi texto
            </Button>
            <Button size="xs" variant="light" color="red" onClick={() => resolveConflict(load)}>
              Descartarlo y cargar la revisión actual
            </Button>
          </Group>
        </Alert>
      )}
      <DefinitionPreview text={text} triggers={triggers} height={380} />
      <JsonInput
        aria-label="Definición del flujo"
        autosize
        minRows={16}
        maxRows={36}
        formatOnBlur
        readOnly={!canWrite}
        value={text}
        onChange={setText}
        error={parsed.ok ? undefined : parsed.message}
        styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)" } }}
      />
      <IssuesList issues={issues} />
      {!conflict && <ErrorAlert error={save.error ?? publish.error ?? validate.error} />}
      {canWrite && (
        <Group>
          <Button variant="default" disabled={!parsed.ok} loading={validate.isPending} onClick={() => parsed.ok && validate.mutate(parsed.value as DefinitionIn)}>
            Validar
          </Button>
          <Button disabled={!parsed.ok || (!!draft && !dirty)} loading={save.isPending} onClick={() => parsed.ok && save.mutate(parsed.value as DefinitionIn)}>
            {draft ? "Guardar borrador" : "Crear nueva versión"}
          </Button>
          {draft && (
            <Button
              color="green"
              disabled={dirty || (draft.issues?.length ?? 0) > 0}
              loading={publish.isPending}
              onClick={() => publish.mutate(draft.revision)}
            >
              Publicar v{draft.version}
            </Button>
          )}
        </Group>
      )}
    </Stack>
  );
}

function VersionsTab({ workflowId }: { workflowId: string }) {
  const [viewing, setViewing] = useState<number | null>(null);
  const versions = useQuery({
    queryKey: ["workflow", workflowId, "versions"],
    queryFn: () => unwrap(api.GET("/api/v1/workflows/{workflow_id}/versions", { params: { path: { workflow_id: workflowId } } })),
  });
  return (
    <>
      <ErrorAlert error={versions.error} />
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Versión</Table.Th>
            <Table.Th>Estado</Table.Th>
            <Table.Th>Revisión</Table.Th>
            <Table.Th>Publicada</Table.Th>
            <Table.Th>Hash</Table.Th>
            <Table.Th />
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {versions.data?.map((v) => (
            <Table.Tr key={v.id}>
              <Table.Td>v{v.version}</Table.Td>
              <Table.Td>
                <StatusBadge status={v.state} />
              </Table.Td>
              <Table.Td>{v.revision}</Table.Td>
              <Table.Td>{formatDate(v.published_at)}</Table.Td>
              <Table.Td>
                <Text ff="monospace" size="xs">
                  {v.definition_hash.slice(0, 12)}
                </Text>
              </Table.Td>
              <Table.Td ta="right">
                <Button size="compact-xs" variant={viewing === v.version ? "light" : "subtle"} aria-label={`Abrir versión ${v.version}`} onClick={() => setViewing(v.version)}>
                  Ver
                </Button>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {viewing !== null && <VersionViewer workflowId={workflowId} version={viewing} />}
    </>
  );
}

const EMPTY_INPUT = { string: "", number: 0, integer: 0, boolean: false, object: {}, array: [] };

function RunTab({ wf }: { wf: Detail }) {
  const navigate = useNavigate();
  const inputs = wf.published?.definition.inputs ?? [];
  const [text, setText] = useState(pretty(Object.fromEntries(inputs.map((i) => [i.name, EMPTY_INPUT[i.type]]))));
  const [key, setKey] = useState("");
  const parsed = parseJson(text);
  const run = useMutation({
    mutationFn: (input: Record<string, never>) =>
      unwrap(
        api.POST("/api/v1/workflows/{workflow_id}/runs", {
          params: { path: { workflow_id: wf.id } },
          body: { input, idempotency_key: key || null },
        }),
      ),
    onSuccess: (r) => navigate(`/runs/${r.id}`),
  });
  if (!wf.published) return <Alert color="yellow">Publica una versión para poder ejecutar el flujo.</Alert>;
  return (
    <Stack maw={700}>
      <Text size="sm">
        Se ejecutará la versión publicada <strong>v{wf.published.version}</strong>.
      </Text>
      <JsonInput label="Entrada (JSON)" autosize minRows={4} value={text} onChange={setText} error={parsed.ok ? undefined : parsed.message} formatOnBlur />
      <TextInput
        label="Clave de idempotencia (opcional)"
        description="Si repites la misma clave, se devuelve la misma ejecución en lugar de crear otra."
        value={key}
        onChange={(e) => setKey(e.currentTarget.value)}
        maxLength={128}
      />
      <ErrorAlert error={run.error} />
      <Group>
        <Button disabled={!parsed.ok} loading={run.isPending} onClick={() => parsed.ok && run.mutate(parsed.value as Record<string, never>)}>
          Ejecutar
        </Button>
      </Group>
    </Stack>
  );
}

export function WorkflowDetailPage() {
  const { workflowId = "" } = useParams();
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const wf = useQuery({
    queryKey: ["workflow", workflowId],
    queryFn: () => unwrap(api.GET("/api/v1/workflows/{workflow_id}", { params: { path: { workflow_id: workflowId } } })),
  });
  const archive = useMutation({
    mutationFn: (status: "active" | "archived") =>
      unwrap(api.PATCH("/api/v1/workflows/{workflow_id}", { params: { path: { workflow_id: workflowId } }, body: { status } })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["workflow", workflowId] }),
  });

  // Con datos ya cargados, un fallo al refrescar no quita la página: se perdería lo escrito.
  if (!wf.data) return wf.error ? <ErrorAlert error={wf.error} /> : <Skeleton h={400} />;
  const w = wf.data;
  const canWrite = can("workflows:write") && w.status === "active";

  return (
    <>
      <PageHeader
        title={w.name}
        description={w.description ?? undefined}
        actions={
          <>
            <StatusBadge status={w.status} />
            {can("workflows:write") && (
              <Button variant="default" size="xs" loading={archive.isPending} onClick={() => archive.mutate(w.status === "active" ? "archived" : "active")}>
                {w.status === "active" ? "Archivar" : "Restaurar"}
              </Button>
            )}
          </>
        }
      />
      <ErrorAlert error={archive.error ?? wf.error} />
      <Tabs defaultValue="definition" keepMounted={false}>
        <Tabs.List mb="md">
          <Tabs.Tab value="definition">Definición</Tabs.Tab>
          <Tabs.Tab value="versions">Versiones</Tabs.Tab>
          {can("workflows:execute") && w.status === "active" && <Tabs.Tab value="run">Ejecutar</Tabs.Tab>}
          <Tabs.Tab value="runs">Ejecuciones</Tabs.Tab>
          {can("schedules:manage") && <Tabs.Tab value="schedules">Programaciones</Tabs.Tab>}
          {can("webhooks:manage") && <Tabs.Tab value="triggers">Disparadores</Tabs.Tab>}
          {w.published && <Tabs.Tab value="published">Publicada</Tabs.Tab>}
        </Tabs.List>
        <Tabs.Panel value="definition">
          <DefinitionTab key={w.id} wf={w} canWrite={canWrite} />
        </Tabs.Panel>
        <Tabs.Panel value="versions">
          <VersionsTab workflowId={w.id} />
        </Tabs.Panel>
        <Tabs.Panel value="run">
          <RunTab wf={w} />
        </Tabs.Panel>
        <Tabs.Panel value="runs">
          <RunTable workflowId={w.id} />
        </Tabs.Panel>
        <Tabs.Panel value="schedules">
          <SchedulesTab workflowId={w.id} canRun={w.status === "active"} />
        </Tabs.Panel>
        <Tabs.Panel value="triggers">
          <TriggersTab workflowId={w.id} />
        </Tabs.Panel>
        <Tabs.Panel value="published">{w.published && <JsonView value={w.published.definition} maxHeight={600} />}</Tabs.Panel>
      </Tabs>
    </>
  );
}
