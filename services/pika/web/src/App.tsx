import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes, useParams } from "react-router";
import { AuthGate } from "./components/AuthGate";
import { DECK_ROOT } from "./nodes/deck/tokens";
import { Layout } from "./components/Layout";
import { PublicLayout } from "./components/PublicLayout";
import { Skeleton, SkeletonLines } from "./components/ui";
import { PortalContainer } from "./components/ui-shadcn/portal";
import { ApiContext, ApiError, PikaApi } from "./lib/api";
import { ActiveSessionsPage } from "./pages/ActiveSessions";
import { ArenaPage } from "./pages/Arena";
import { ChatroomsPage } from "./pages/Chatrooms";
import { DevicesPage } from "./pages/Devices";
import { ExtensionsPage } from "./pages/Extensions";
import { NotFoundPage } from "./pages/NotFound";
import { HerderRunPage, HerderRunsPage } from "./pages/HerderRuns";
import { LoginPage } from "./pages/Login";
import { MemoryPage } from "./pages/Memory";
import { SearchPage } from "./pages/Search";
import { SessionListPage } from "./pages/SessionList";
import { SettingsPage } from "./pages/Settings";

// The session page, with its trajectory, transcript renderers, and context viewer, loads on demand in its own chunk.
const DocsPage = lazy(() => import("./pages/Docs").then((module) => ({ default: module.DocsPage })));
const StatisticsPage = lazy(() => import("./pages/Statistics").then((module) => ({ default: module.StatisticsPage })));
const SessionViewPage = lazy(() => import("./pages/SessionView").then((module) => ({ default: module.SessionViewPage })));
// Deck bundles xterm.js and its renderers; it loads on demand too.
const DeckPage = lazy(() => import("./pages/Deck").then((module) => ({ default: module.DeckPage })));

function SessionPageLoading() {
	return (
		<div className="w-full px-6 pt-6" aria-busy="true" aria-label="Loading session">
			<Skeleton className="h-4 w-40" />
			<Skeleton className="mt-4 h-7 w-2/3" />
			<Skeleton className="mt-3 h-5 w-1/2" />
			<Skeleton className="mt-4 h-[58px] w-full" />
			<div className="mt-8">
				<SkeletonLines lines={4} />
			</div>
		</div>
	);
}

/** Deck's frame while its chunk loads: the bar's height on the chrome, so nothing jumps when it arrives. */
function DeckLoading() {
	return (
		<div className="flex h-full flex-col bg-dk-ground" aria-busy="true" aria-label="Loading Deck" {...DECK_ROOT}>
			<div className="h-10 shrink-0 border-b border-dk-line bg-dk-chrome" />
		</div>
	);
}

export function createQueryClient(): QueryClient {
	return new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 30_000,
				refetchOnWindowFocus: false,
				retry: (failures, error) => failures < 1 && !(error instanceof ApiError && error.status < 500),
			},
		},
	});
}

function LegacyRunRedirect() {
	const { id = "" } = useParams();
	return <Navigate to={`/runs/${encodeURIComponent(id)}`} replace />;
}

export function AppRoutes() {
	return (
		<Routes>
			<Route path="docs/*" element={<Suspense fallback={<main className="p-8" role="status">Loading documentation…</main>}><DocsPage /></Suspense>} />
			<Route path="login" element={<LoginPage />} />
			<Route path="public" element={<PublicLayout />}>
				<Route index element={<SessionListPage />} />
				<Route path="s/:id" element={<Suspense fallback={<SessionPageLoading />}><SessionViewPage /></Suspense>} />
				<Route path="statistics" element={<Suspense fallback={<SessionPageLoading />}><StatisticsPage /></Suspense>} />
				<Route path="search" element={<SearchPage />} />
				<Route path="*" element={<NotFoundPage />} />
			</Route>
			<Route element={<AuthGate />}>
				{/*
				 * Deck is an app of its own: it fills the window with its own bar instead of the band. One route, so picking a
				 * node or terminal keeps the page, its socket, and its channels.
				 */}
				<Route path="deck/:node?/:terminal?" element={<Suspense fallback={<DeckLoading />}><DeckPage /></Suspense>} />
				<Route element={<Layout />}>
					<Route index element={<SessionListPage />} />
					<Route
						path="s/:id"
						element={
							<Suspense fallback={<SessionPageLoading />}>
								<SessionViewPage />
							</Suspense>
						}
					/>
					<Route path="statistics" element={<Suspense fallback={<SessionPageLoading />}><StatisticsPage /></Suspense>} />
					<Route path="extensions" element={<ExtensionsPage />} />
					<Route path="arena" element={<ArenaPage />} />
					<Route path="runs" element={<HerderRunsPage />} />
					<Route path="runs/:id" element={<HerderRunPage />} />
					<Route path="herder" element={<Navigate to="/runs" replace />} />
					<Route path="herder/:id" element={<LegacyRunRedirect />} />
					<Route path="active" element={<ActiveSessionsPage />} />
					<Route path="chatrooms" element={<ChatroomsPage />} />
					<Route path="chatrooms/:room" element={<ChatroomsPage />} />
					<Route path="devices" element={<DevicesPage />} />
					<Route path="memory" element={<MemoryPage />} />
					<Route path="settings" element={<SettingsPage />} />
					<Route path="search" element={<SearchPage />} />
					<Route path="*" element={<NotFoundPage />} />
				</Route>
			</Route>
		</Routes>
	);
}

export function AppProviders({ api, queryClient, children }: { api: PikaApi; queryClient: QueryClient; children: ReactNode }) {
	const defaultPortal = typeof document !== "undefined" ? document.body : null;
	return (
		<ApiContext.Provider value={api}>
			<QueryClientProvider client={queryClient}>
				<PortalContainer.Provider value={defaultPortal}>{children}</PortalContainer.Provider>
			</QueryClientProvider>
		</ApiContext.Provider>
	);
}

export function App({ base }: { base: string }) {
	const [api] = useState(() => new PikaApi(base));
	const [queryClient] = useState(createQueryClient);
	return (
		<AppProviders api={api} queryClient={queryClient}>
			<BrowserRouter basename={base}>
				<AppRoutes />
			</BrowserRouter>
		</AppProviders>
	);
}
