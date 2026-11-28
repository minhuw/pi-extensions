import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { readBasePath } from "./lib/base";
import "./styles.css";

const DevAgentation =
	import.meta.env.DEV && import.meta.env.MODE !== "test" ? lazy(() => import("./DevAgentation")) : null;

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<App base={readBasePath()} />
		{DevAgentation && (
			<Suspense fallback={null}>
				<DevAgentation />
			</Suspense>
		)}
	</StrictMode>,
);
