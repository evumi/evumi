The bundled browser runtime comes from the Plausible Analytics v3.2.1 tracker,
https://github.com/plausible/analytics/tree/v3.2.1/tracker (MIT).
The original copyright and permission notice is retained in LICENSE.
Evumi's framework adapters and route normalization are separate from that runtime.
Builds verify all vendored source checksums and expose the upstream npm exports through a virtual entry.

Evumi replaces the networking import at build time with its own bounded retry
transport. Event and engagement capture remain upstream code; retry buffering,
delivery IDs and queue age fields are Evumi additions, not upstream guarantees.
