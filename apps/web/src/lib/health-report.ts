/** Health endpoints use HTTP 503 for a completed assessment that found a problem. */
export async function readHealthReport<T>(
  response: Response,
  kind: "system_snapshot" | "safety_posture",
): Promise<T> {
  const body = await response.json().catch(() => null);
  const data = body?.data;
  const status =
    kind === "system_snapshot" ? data?.summary?.status : data?.status;
  if (
    response.status === 503 &&
    body?.object === kind &&
    status === "unhealthy"
  ) {
    return data;
  }
  if (!response.ok || !body) {
    throw new Error(
      body?.error?.message ?? body?.message ?? `HTTP ${response.status}`,
    );
  }
  return data ?? body;
}
