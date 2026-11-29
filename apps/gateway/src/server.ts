// Keep the executable entry point separate from the exported Hono application.
// Otherwise Bun auto-serves the default export in addition to our WebSocket server.
import { startGateway } from "./index";

await startGateway();
