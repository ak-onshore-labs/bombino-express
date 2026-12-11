import express, { type Express } from "express";
import fs from "fs";
import path from "path";

const DEFAULT_APP_URL = "https://bombino.onshorelabs.co.in";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function setMeta(html: string, property: string, content: string): string {
  const tag = new RegExp(`(<meta\\s+property="${property}"\\s+content=")[^"]*(")`);
  return html.replace(tag, (_m, open: string, close: string) => `${open}${content}${close}`);
}

/** index.html with the link-preview tags naming this shipment. */
function shipmentPreviewHtml(indexHtml: string, awb: string): string {
  const appUrl = (process.env.APP_URL?.trim() || DEFAULT_APP_URL).replace(/\/+$/, "");
  const title = escapeHtml(`Shipment ${awb} · Bombino Express`);
  const url = escapeHtml(`${appUrl}/shipment/${encodeURIComponent(awb)}`);

  let html = indexHtml.replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`);
  html = setMeta(html, "og:title", title);
  html = setMeta(html, "og:description", "Track this shipment live with Bombino Express.");
  html = setMeta(html, "og:url", url);
  return html;
}

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, "public");
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }
  const indexPath = path.resolve(distPath, "index.html");
  let indexHtml: string | null = null;

  app.use(express.static(distPath));

  // Shared tracking links: crawlers read the preview tags, they run no JS.
  app.get("/shipment/:awb", (req, res) => {
    try {
      indexHtml ??= fs.readFileSync(indexPath, "utf-8");
      const awb = req.params.awb.trim();
      if (!awb) throw new Error("empty AWB");
      res.type("html").send(shipmentPreviewHtml(indexHtml, awb));
    } catch {
      res.sendFile(indexPath);
    }
  });

  // fall through to index.html if the file doesn't exist
  app.use("*", (_req, res) => {
    res.sendFile(indexPath);
  });
}
