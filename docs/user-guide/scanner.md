# Scanner findings and bead recovery

Open **Utilities → Ultimate Bug Scanner (ubs)** to run a scan, review findings,
and turn actionable results into beads. The Gateway host must have `ubs`
installed; `GET /api/scanner/health` reports its availability. Creating or
verifying beads also requires `br` and the project's Beads database. Scanner
routes require Gateway administrator access. Demo mode does not run live scans
or change review decisions.

## Configure the project and storage

The scanner uses the same project root as Beads, resolved by `getBrProjectRoot`:
`BR_PROJECT_ROOT` takes precedence over `BEADS_PROJECT_ROOT`. If neither is set,
the Gateway resolves its working directory. Set an explicit absolute root when
the Gateway process runs outside the project you want to scan:

```bash
BR_PROJECT_ROOT=/absolute/path/to/project
DB_FILE_NAME=/persistent/path/gateway.db
```

Use a persistent database and run `bun db:migrate` when upgrading. Migration
`0020_durable_scanner_triage` adds scan results, findings, and review records.
The newest **50 scans per project** are retained. Dismissals and bead delivery
records persist independently of this bounded history and survive restarts.
`GET /api/scanner/history` lists retained scans; `GET /api/scanner/scans/:id`
returns a retained result.

Finding IDs are stable for the same project, language/scope, normalized file
path, source location, rule/category, and message. Repeating the same scan updates the same
triage item, preserving its dismissal and linked bead. A changed message or
source location can identify a different finding. Separate project roots do
not share review decisions.

## Review findings

Choose a scan profile and select **Run UBS Scan**. Use **Finding status**,
**Finding severity**, and **File path contains** to narrow the results. The
default view shows open findings; **Previous findings** and **Next findings**
page through the complete filtered list, 20 items at a time.

Findings show their source location when available, category, suggested action
when reported, and confidence. Project-wide aggregates display **Project
finding**, their language, and reported occurrence count without inventing a
file or line number. Textual confidence labels are shown as reported;
numeric confidence is displayed as a percentage. Missing confidence is **Not
reported**. Findings suppressed by UBS configuration show their suppression
reason without attributing the decision to a reviewer.

- **Create bead:** Select a priority and create an actionable task. Defaults
  are P0 for critical, P1 for high, P2 for medium, and P3 for low severity.
  Creation uses the shared, project-aware Beads mutation path and records the
  resulting bead ID on the finding. Repeating a confirmed request returns the
  existing link.
- **Dismiss finding:** Enter a reviewer and a reason, then confirm. The
  **Dismissed** filter shows the recorded decision. Failed requests preserve
  the draft so it can be corrected or retried.

A completed scan that finds problems may have status `failed`. An incomplete
or malformed scan, unavailable executable, or scanner execution error has
status `error` and is shown explicitly. An unavailable findings list is not
displayed as an empty, clean result. Inspect the scan's `status`, `exitCode`,
and `error` fields when calling the API; HTTP success alone does not establish
that scanning completed successfully.

## Recover an interrupted bead creation

The Gateway records the attempt before invoking Beads. If the command's outcome
cannot be confirmed, the finding remains `pending` or `uncertain` and another
creation is blocked. The command may already have created a bead; attempts are
never blindly replayed after a timeout or restart.

Inspect Beads in the configured project and the mutation audit. If the matching
bead exists, enter its ID in **Existing bead ID** and choose **Link existing
bead**. The Gateway reads that bead in the same project and requires its
`external_ref` to equal `ubs:<findingId>` exactly. Linking verifies an existing
bead; it does not invoke `br create` or clear the receipt to permit recreation.
A mismatch leaves the previous state and the form draft intact.

API clients can perform the same recovery:

```http
POST /api/scanner/findings/fnd_example/link-bead
Content-Type: application/json

{"beadId":"bd-existing"}
```

For this example, the bead must have `external_ref` equal to `ubs:fnd_example`.
A confirmed link returns HTTP 200 with `data.beadId`, `data.findingId`,
`data.title`, `data.type`, and `data.priority`.

| HTTP status / error code | Meaning and next action |
| --- | --- |
| `409 BEAD_CREATION_IN_PROGRESS` | A creation attempt is already recorded. Refresh the finding and inspect the existing bead before attempting recovery. |
| `409 BEAD_CREATION_UNCERTAIN` | Creation may have completed without confirmation. Verify the result and link the matching existing bead. |
| `409 BEAD_LINK_MISMATCH` | The selected bead does not match the finding, or conflicts with an already confirmed link. Check the project, bead ID, and external reference. |
| `404 FINDING_NOT_FOUND` | The finding is not available in the configured project's retained findings. Check the project and finding ID. |

If no matching bead can be verified, keep the unresolved receipt and investigate
the command outcome. The scanner does not offer a reset-and-recreate action.
