import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

type Dependency = {
  id: string;
  title?: string;
  status?: string;
  dependency_type?: string;
  dep_type?: string;
};

export function BeadDependencies({
  beadId,
  repositoryId = "",
}: {
  beadId: string;
  repositoryId?: string;
}) {
  const client = useQueryClient();
  const path = `/api/beads/${encodeURIComponent(beadId)}`;
  const scope = repositoryId
    ? `?repositoryId=${encodeURIComponent(repositoryId)}`
    : "";
  const [prerequisite, setPrerequisite] = useState("");
  const detail = useQuery({
    queryKey: ["beads", repositoryId, "details", beadId],
    queryFn: async ({ signal }): Promise<Dependency[]> => {
      const response = await fetch(`${path}${scope}`, { signal });
      const json = await response.json();
      if (!response.ok)
        throw new Error(json.error?.message ?? "Could not load dependencies");
      return json.data.dependencies ?? [];
    },
  });
  const link = useMutation({
    mutationFn: async (dependsOnId: string): Promise<string> => {
      const response = await fetch(`${path}/deps${scope}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dependsOnId }),
      });
      const json = await response.json();
      if (!response.ok)
        throw new Error(json.error?.message ?? "Could not link prerequisite");
      return json.data.action === "already_exists"
        ? `${dependsOnId} is already linked.`
        : `Linked ${dependsOnId}.`;
    },
    onSuccess: async () => {
      setPrerequisite("");
      await client.invalidateQueries({ queryKey: ["beads", repositoryId] });
    },
  });
  return (
    <section aria-label="Dependencies">
      <h3>Dependencies</h3>
      {detail.isPending && <p>Loading dependencies…</p>}
      {detail.error && <p role="alert">{detail.error.message}</p>}
      {detail.data &&
        (detail.data.length ? (
          <ul>
            {detail.data.map((dep) => {
              const relationship = dep.dependency_type ?? dep.dep_type;
              return (
                <li key={`${dep.id}:${relationship ?? ""}`}>
                  <span className="mono">{dep.id}</span> {dep.title}
                  {relationship && ` · ${relationship}`}
                  {dep.status && ` · ${dep.status}`}
                </li>
              );
            })}
          </ul>
        ) : (
          <p>No dependencies.</p>
        ))}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (prerequisite.trim() && !link.isPending)
            link.mutate(prerequisite.trim());
        }}
      >
        <div className="modal__field">
          <label htmlFor="bead-prerequisite">Prerequisite bead ID</label>
          <input
            id="bead-prerequisite"
            value={prerequisite}
            disabled={link.isPending}
            onChange={(event) => {
              setPrerequisite(event.target.value);
              link.reset();
            }}
          />
        </div>
        <button
          type="submit"
          className="btn btn--primary"
          disabled={!prerequisite.trim() || link.isPending}
        >
          {link.isPending ? "Linking…" : "Link prerequisite"}
        </button>
        {link.isError && <p role="alert">{link.error.message}</p>}
        {link.isSuccess && <output>{link.data}</output>}
      </form>
    </section>
  );
}
