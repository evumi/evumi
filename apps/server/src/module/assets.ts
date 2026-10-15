import { Elysia } from "elysia";

import {
  trackerAsset,
  trackerPackageFilename,
  trackerPackagePath,
} from "@evumi/tracker-assets";
import { HttpError } from "@evumi/shared";
export function assetsModule() {
  return new Elysia({ name: "evumi-assets", prefix: "", aot: false })
    .get("/js/:name", async ({ params }) => {
      const path = trackerAsset(params.name);
      if (!path || !(await Bun.file(path).exists()))
        throw new HttpError(404, "Tracker asset not found");
      return new Response(Bun.file(path), {
        headers: {
          "content-type":
            params.name === "LICENSE" ? "text/plain" : "application/javascript",
          "cache-control": "public, max-age=3600",
          "x-content-type-options": "nosniff",
        },
      });
    })
    .get("/sdk/:name", async ({ params }) => {
      if (params.name !== trackerPackageFilename)
        throw new HttpError(404, "SDK package not found");
      const file = Bun.file(trackerPackagePath);
      if (!(await file.exists()))
        throw new HttpError(
          503,
          "Build the tracker SDK package before downloading",
        );
      return new Response(file, {
        headers: {
          "content-type": "application/gzip",
          "content-disposition": `attachment; filename="${trackerPackageFilename}"`,
          "cache-control": "public, max-age=0, must-revalidate",
          "x-content-type-options": "nosniff",
        },
      });
    });
}
