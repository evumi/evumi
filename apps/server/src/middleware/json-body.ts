import { HttpError } from "@evumi/shared";

/** Used only on JSON routes. Raw auth, event and file-upload streams opt out. */
export async function parseJsonBody({
  request,
  contentType,
}: {
  request: Request;
  contentType?: string;
}) {
  if (contentType !== "application/json") return;
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Invalid request");
  }
}
