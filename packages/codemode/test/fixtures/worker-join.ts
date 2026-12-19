// No other referenced handles: an unref'ed worker would leave the top-level await unsettled.
import { CodemodeSandbox } from "../../src/runtime/host.ts";

let exited: Promise<void> | undefined;
const sandbox = new CodemodeSandbox({
	keepAliveUntilExit: true,
	onWorkerStarted: (exit) => {
		exited = exit;
	},
});
const result = await sandbox.execute("return 42");
await sandbox.close();
if (!result.ok || !exited) throw new Error("Worker did not start or complete");
await exited;
console.log(result.value);
