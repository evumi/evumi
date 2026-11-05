import "@evumi/analytics-react/styles.css";
import { EvumiAnalytics, EvumiProvider } from "@evumi/analytics-react";
import { QueryClient } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { hostFixture, sessionFixture, type HostFixtureStatus } from "./fixtures";

const fixture = new URLSearchParams(window.location.search).get("fixture") ?? "session";
const client = fixture === "session" ? sessionFixture() : hostFixture(fixture as HostFixtureStatus);
const queryClient = new QueryClient();

const root = document.getElementById("root");
if (!root) throw new Error("missing #root element");

createRoot(root).render(
  <StrictMode>
    <main style={{ maxWidth: 1040, margin: "0 auto", padding: 24, fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: 20 }}>Minimal host</h1>
      <p style={{ fontSize: 13, color: "#71717a" }}>Fixture: {fixture}. Try ?fixture=needs_connection, needs_site, reauth_required or provider_unavailable.</p>
      <EvumiProvider client={client} queryClient={queryClient} timeZone="UTC">
        <EvumiAnalytics />
      </EvumiProvider>
    </main>
  </StrictMode>,
);
