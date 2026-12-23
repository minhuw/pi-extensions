import { useId, useState } from "react";
import { plural } from "../lib/format";
import type { ArenaRanking } from "../lib/types";
import { Icon } from "./icons";
import { modelMakerName, ModelMark } from "./ModelName";
import { cx } from "./ui";

const PREVIEW_ROWS = 5;

/** Equal displayed Elo shares a rank. The server supplies a stable order within each tie. */
export function ArenaRankings({ rankings }: { rankings: ArenaRanking[] }) {
	const [expanded, setExpanded] = useState(false);
	const [explain, setExplain] = useState(false);
	const infoId = useId();
	const heading = useId();
	const routes = new Map<string, number>();
	for (const { modelId } of rankings) routes.set(modelId, (routes.get(modelId) ?? 0) + 1);
	const games = rankings.reduce((n, row) => n + row.wins + row.draws + row.losses, 0) / 2;
	const visible = expanded ? rankings : rankings.slice(0, PREVIEW_ROWS);
	let rank = 0;

	return (
		<section aria-labelledby={heading} className="mt-5 rounded-lg border border-line bg-raised">
			<div className="flex items-center justify-between gap-2 px-3 py-2 sm:px-4">
				<div className="flex flex-wrap items-baseline gap-x-2">
					<h2 id={heading} className="text-[14px] font-semibold text-ink">Overall rankings</h2>
					<span className="tnum text-[12px] text-muted">{plural(games, "rated match", "rated matches")}</span>
				</div>
				<button
					type="button"
					aria-label="How Elo works"
					aria-expanded={explain}
					aria-controls={infoId}
					onClick={() => setExplain(!explain)}
					className="-my-1 -mr-1 inline-flex shrink-0 items-center gap-1 rounded p-1 text-[12px] text-muted hover:bg-hover hover:text-ink"
				>
					<Icon name="info" size={15} />
					<span className="hidden sm:inline">How Elo works</span>
				</button>
			</div>
			<p hidden={!explain} id={infoId} className="max-w-[90ch] px-3 pb-3 text-[12.5px] leading-5 text-muted sm:px-4">
				Each model starts at 1500 Elo per provider (K = 32). Beating a stronger opponent earns more points.
				A draw scores half a point. Ratings use blind wins, draws and losses across all projects, regardless of adoption or list filters.
			</p>
			{rankings.length === 0 ? (
				<p className="px-3 pb-3 text-[13px] text-muted sm:px-4">Rankings appear after the first blind win or draw.</p>
			) : (
				<table aria-labelledby={heading} className="tnum w-full table-fixed text-right text-[12px] sm:text-[13px]">
					<thead className="border-y border-line bg-soft/50 text-[11.5px] text-muted [&_th]:py-1 [&_th]:font-medium">
						<tr>
							<th scope="col" className="w-8 text-center sm:w-12" aria-label="Rank">#</th>
							<th scope="col" className="text-left">Model</th>
							<th scope="col" className="w-11 sm:w-20">Elo</th>
							<th scope="col" className="w-12 sm:w-20">Games</th>
							<th scope="col" className="w-6 sm:w-16" aria-label="Wins">W<span className="max-sm:hidden">ins</span></th>
							<th scope="col" className="w-6 sm:w-16" aria-label="Draws">D<span className="max-sm:hidden">raws</span></th>
							<th scope="col" className="w-8 pr-3 sm:w-20 sm:pr-4" aria-label="Losses">L<span className="max-sm:hidden">osses</span></th>
							<th scope="col" className="hidden w-1/5 px-4 text-left lg:table-cell">Results</th>
						</tr>
					</thead>
					<tbody>
						{visible.map(({ provider, modelId, elo, wins, draws, losses }, index) => {
							if (index === 0 || elo !== visible[index - 1].elo) rank = index + 1;
							const maker = modelMakerName(modelId);
							const showRoute = maker && routes.get(modelId)! > 1 && maker.toLowerCase() !== provider.toLowerCase();
							return (
								<tr key={JSON.stringify([provider, modelId])} className="border-b border-line text-ink last:border-b-0 hover:bg-hover">
									<td className={cx("text-center", rank === 1 ? "font-semibold text-accent" : "text-subtle")}>{rank}</td>
									<th scope="row" className="py-1.5 text-left font-medium" title={`${provider}/${modelId}`}>
										<div className="flex flex-wrap items-center gap-x-2 pr-1">
											<span className="min-w-0 [overflow-wrap:anywhere]">{modelId}</span>{" "}
											<span className="inline-flex min-w-0 items-center gap-1 text-[11.5px] font-normal text-muted">
												<ModelMark model={modelId} size={14} className="shrink-0" />
												<span className="[overflow-wrap:anywhere]">{maker ?? provider}{showRoute && ` via ${provider}`}</span>
											</span>
										</div>
									</th>
									<td className="font-semibold">{elo}</td>
									<td>{wins + draws + losses}</td>
									<td className={wins ? "text-green" : "text-subtle"}>{wins}</td>
									<td className="text-subtle">{draws}</td>
									<td className={cx("pr-3 sm:pr-4", losses ? "text-red" : "text-subtle")}>{losses}</td>
									<td className="hidden px-4 lg:table-cell">
										<div aria-hidden="true" className="flex h-1.5 overflow-hidden rounded-full">
											<span className="bg-green/75" style={{ flex: wins }} />
											<span className="bg-muted/40" style={{ flex: draws }} />
											<span className="bg-red/70" style={{ flex: losses }} />
										</div>
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			)}
			{rankings.length > PREVIEW_ROWS && (
				<button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
					className="w-full rounded-b-lg border-t border-line py-1.5 text-[12px] font-medium text-accent hover:bg-hover">
					{expanded ? "Show top 5" : `Show all ${rankings.length} models`}
				</button>
			)}
		</section>
	);
}
