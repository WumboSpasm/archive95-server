import { Database } from '@db/sqlite';
import { format } from "@std/fmt/bytes";
import { parseArgs } from '@std/cli/parse-args';
import * as pathUtils from '@std/path';

import * as utils from './utils.js';

globalThis.scriptContext = 'build';

// Parse command-line arguments
const args = parseArgs(Deno.args, {
	boolean: ['clean'],
	string: ['config'],
	default: { clean: false, config: 'config.json' },
});

// Load configuration
utils.loadConfig(args['config']);

// Load information about sources
const sources = JSON.parse(Deno.readTextFileSync(pathUtils.join(config.inputPath, 'sources.json')));

// Load overrides for MIME types/character encodings
const overridesPath = pathUtils.join(config.inputPath, 'overrides.json');
const overrides = utils.getPathInfo(overridesPath)?.isFile ? JSON.parse(Deno.readTextFileSync(overridesPath)) : {};

// Load type index if it already exists
const typeIndexPath = pathUtils.join(config.buildPath, 'types.json');
const typeIndex = !args['clean'] && utils.getPathInfo(typeIndexPath)?.isFile ? JSON.parse(Deno.readTextFileSync(typeIndexPath)) : {};

// Get paths of temporary build directory
const tempBuildPath = pathUtils.join(config.buildPath, '.temp');

// Get unique paths of helper files (conversion input/output, MIME type detection)
// These need to be unique because several files are prepared concurrently
let helperFileCount = 0;
const getHelperPath = name => pathUtils.join(tempBuildPath, `.${name}${helperFileCount++}`);

// Amount of files to prepare concurrently (defaults to the amount of logical CPU cores)
const buildConcurrency = Math.max(1, config.buildConcurrency || navigator.hardwareConcurrency || 1);

// Cache of MIME types derived purely from file extensions
const extTypeCache = new Map();

// Often reused regular expressions
const linkExp = /((?:href|src|action|background|code|codebase|rectangle|http-equiv\s*=\s*["']?refresh["']?[^>]+content)\s*=\s*)((["'])(?:(?!\3|>).)+\3|[^>\s]+)/gis;
const baseExp = /<base\s+h?ref\s*=\s*("[^">]+"|[^>\s]+)/is;

// Internal name for index files in directory browser
const browseIndexName = '[__ARCHIVE95_INDEX__]';

// Initialize indexes for quick lookup
const urlIndex = {};
const pathIndex = {};
const screenshotIndex = {};
const inlinksIndex = {};
const browseIndex = [];

// Instantiate database and insert statement
let database, insertStatement;

// Do the build
(async function performBuild() {
	const startTime = Date.now();

	// Delete loose temporary files if they exist
	if (utils.getPathInfo(tempBuildPath)?.isDirectory) {
		utils.logMessage('deleting loose temp files...');
		Deno.removeSync(tempBuildPath, { recursive: true });
	}

	// Build URL/path/screenshot indexes
	utils.logMessage('building indexes...');
	buildIndexes();

	// Create the build and temporary directories
	Deno.mkdirSync(tempBuildPath, { recursive: true });

	// Save source information to file
	utils.logMessage('saving source information...')
	const sourcesPath = pathUtils.join(tempBuildPath, 'sources.json');
	Deno.writeTextFileSync(sourcesPath, JSON.stringify(sources, null, '\t'));

	// Initialize the new database
	if (config.buildFeatures.includes('database')) {
		utils.logMessage('creating new database...');
		database = new Database(pathUtils.join(tempBuildPath, 'archive95.sqlite'), { create: true });
		database.exec('PRAGMA journal_mode = WAL');
		// The database lives in the temp build directory and is discarded if the build is interrupted,
		// so there is no need to fsync after every one of the ~285k autocommitted inserts
		database.exec('PRAGMA synchronous = OFF');
		database.exec('PRAGMA shrink_memory');
		database.exec(`CREATE VIRTUAL TABLE search USING FTS5 (source UNINDEXED, url UNINDEXED, offset UNINDEXED, decodedUrl, title, content, format UNINDEXED, orphan UNINDEXED, error UNINDEXED, broken UNINDEXED)`);
		database.exec("INSERT INTO search (search, rank) VALUES ('rank', 'bm25(0, 0, 0, 1, 1000, 1000, 0, 0, 0, 0)')");
		insertStatement = database.prepare('INSERT INTO search (source, url, offset, decodedUrl, title, content, format, orphan, error, broken) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
	}

	// Gather the total amount of build steps
	let total = 0, current = 0;
	// One step for each valid URL
	total += Object.values(urlIndex).map(entries => entries.filter(entry => !entry.skip).length).reduce((sum, n) => sum + n, 0);
	// One step for each valid orphan
	total += Object.values(pathIndex).map(entries => Object.values(entries).filter(entry => entry.url === null && !entry.skip).length).reduce((sum, n) => sum + n, 0);
	// One step for each screenshot
	total += Object.values(screenshotIndex).map(entries => entries.length).reduce((sum, n) => sum + n, 0);

	// Gather archive info for every URL and orphan up front, in the same order they will be built, so that the
	// expensive per-file work (type detection, text conversion, media conversion) can be performed concurrently
	// ahead of the strictly ordered build steps (link resolution, inlinks, directory browser, database)
	const urlJobs = [];
	for (const normalizedUrl in urlIndex) {
		// Gather archive info
		const archives = [];
		const urlEntries = urlIndex[normalizedUrl];
		for (const urlEntry of urlEntries) {
			if (!urlEntry.skip) {
				const archive = {
					source: urlEntry.source,
					url: urlEntry.url,
					path: urlEntry.path,
					date: urlEntry.date,
					archived: urlEntry.archived,
					modified: urlEntry.modified,
					size: 0,
					types: [],
					files: [],
					warn: urlEntry.warn,
					error: urlEntry.error,
					broken: urlEntry.broken,
					offset: urlEntry.offset,
					indexEntry: urlEntry,
				};
				archives.push(archive);
				urlEntry.archive = archive;
			}
		}

		// Don't proceed if there are no valid archives for the current URL
		if (archives.length > 0)
			urlJobs.push({ normalizedUrl, archives });
	}

	const orphanJobs = [];
	for (const sourceId in pathIndex) {
		for (const normalizedPath in pathIndex[sourceId]) {
			const pathEntry = pathIndex[sourceId][normalizedPath];
			// Orphans do not have an associated URL, and we should only build archives of valid orphans
			if (pathEntry.url !== null || pathEntry.skip)
				continue;

			// Gather archive info
			const archive = {
				source: sourceId,
				url: null,
				path: pathEntry.path,
				date: pathEntry.date,
				archived: pathEntry.archived,
				modified: pathEntry.modified,
				size: 0,
				types: [],
				files: [],
				warn: false,
				error: pathEntry.error,
				broken: pathEntry.broken,
				offset: null,
				indexEntry: pathEntry,
			};
			pathEntry.archive = archive;
			orphanJobs.push({ normalizedPath, archive });
		}
	}

	// Start preparing archive files ahead of time, in build order
	const preparedFiles = createPrefetcher(
		[...urlJobs.flatMap(job => job.archives), ...orphanJobs.map(job => job.archive)],
		prepareFile,
		buildConcurrency,
	);

	// Build the URL file tree
	for (const { normalizedUrl, archives } of urlJobs) {
		// Create the containing directory for the current URL
		const urlDir = utils.getArchiveRootDir(normalizedUrl, 'urls', tempBuildPath);
		Deno.mkdirSync(urlDir, { recursive: true });

		// Create subdirectories for each archive of the current URL with file data and important information
		for (let i = 0; i < archives.length; i++) {
			const archive = archives[i];
			utils.logMessage(`[${++current}/${total}] building ${archive.source} archive for ${normalizedUrl}...`);

			// Create the files
			const targetDir = pathUtils.join(urlDir, i.toString().padStart(2, '0') + '_' + archive.source);
			await buildArchive(archive, targetDir, await preparedFiles.next());
			if (archive.files.length == 0)
				continue;
		}

		// Save archive info to a file
		const archivesPath = pathUtils.join(urlDir, 'archives.json');
		Deno.writeTextFileSync(archivesPath, JSON.stringify(archives, null, '\t'));
	}

	// Build the orphan file tree
	for (const { normalizedPath, archive } of orphanJobs) {
		utils.logMessage(`[${++current}/${total}] building ${archive.source} archive for ${normalizedPath}...`);

		// Create the files
		const targetDir = utils.getArchiveRootDir(pathUtils.join(archive.source, normalizedPath), 'orphans', tempBuildPath);
		await buildArchive(archive, targetDir, await preparedFiles.next());
		if (archive.files.length == 0)
			continue;

		// Save archive info to a file
		const archivePath = pathUtils.join(targetDir, 'archive.json');
		Deno.writeTextFileSync(archivePath, JSON.stringify(archive, null, '\t'));
	}

	// Close the database and disable journaling since we won't be performing write operations ever again
	if (config.buildFeatures.includes('database')) {
		database.exec('PRAGMA journal_mode = OFF');
		database.close();
	}

	// Build the screenshot file tree
	if (config.buildFeatures.includes('screenshots')) {
		// Generate thumbnails ahead of time, in build order
		const getScreenshotPath = screenshot => pathUtils.join(Deno.cwd(), config.inputPath, 'screenshots', screenshot.source, utils.safeDecode(screenshot.path));
		const thumbnails = createPrefetcher(
			Object.values(screenshotIndex).flat(),
			async screenshot => (await new Deno.Command('convert', { args: [getScreenshotPath(screenshot), '-geometry', 'x64', '-'], stdout: 'piped', stderr: 'piped' }).output()).stdout,
			buildConcurrency,
		);

		for (const normalizedUrl in screenshotIndex) {
			const screenshots = screenshotIndex[normalizedUrl];

			// Create the containing directory for the current URL
			const urlDir = utils.getArchiveRootDir(normalizedUrl, 'screenshots', tempBuildPath);
			Deno.mkdirSync(urlDir, { recursive: true });

			// Create subdirectories for each screenshot of the current URL with file data and important information
			for (let i = 0; i < screenshots.length; i++) {
				const screenshot = screenshots[i];

				// Create subdirectory with the naming format <index>_<source>
				const targetDir = pathUtils.join(urlDir, i.toString().padStart(2, '0') + '_' + screenshot.source);
				Deno.mkdirSync(targetDir, { recursive: true });

				// Create the files
				utils.logMessage(`[${++current}/${total}] building ${screenshot.source} screenshot for ${normalizedUrl}...`);
				const sourcePath = getScreenshotPath(screenshot);
				const thumbnail = await thumbnails.next();
				if (config.buildFeatures.includes('symlinks'))
					Deno.symlinkSync(sourcePath, pathUtils.join(targetDir, 'screenshot'));
				else
					Deno.copyFileSync(sourcePath, pathUtils.join(targetDir, 'screenshot'));
				Deno.writeFileSync(pathUtils.join(targetDir, 'thumbnail'), thumbnail);
			}

			// Save screenshot info to file
			const screenshotsPath = pathUtils.join(urlDir, 'screenshots.json');
			Deno.writeTextFileSync(screenshotsPath, JSON.stringify(screenshots, null, '\t'));
		}
	}

	// Sort inlinks.json files
	if (config.buildFeatures.includes('inlinks')) {
		utils.logMessage('sorting inlinks...');
		for (const inlinksDir in inlinksIndex) {
			const inlinksPath = inlinksIndex[inlinksDir].inlinksPath;
			const inlinks = JSON.parse(Deno.readTextFileSync(inlinksPath));
			if (inlinks.length > 1) {
				inlinks.sort((a, b) => {
					const protocolExp = /^(?:https?|ftp):/i;
					const aIsUrl = protocolExp.test(a.url);
					const bIsUrl = protocolExp.test(b.url);
					return aIsUrl == bIsUrl
						? a.url.localeCompare(b.url, 'en', { sensitivity: 'base' })
						: (aIsUrl ? -1 : 1);
				});
				Deno.writeTextFileSync(inlinksPath, JSON.stringify(inlinks, null, '\t'));
			}
		}
	}

	// Sort browse.json files and format size field
	if (config.buildFeatures.includes('browse')) {
		utils.logMessage('sorting directory browser entries...');
		const formatSize = size => format(size, { maximumFractionDigits: 1 }).replace(/ (.).*$/, (_, c) => c == 'B' ? '' : c.toUpperCase());
		for (const browsePath of browseIndex) {
			const browse = JSON.parse(Deno.readTextFileSync(browsePath));
			browse.files.sort((a, b) => {
				if (a.name == browseIndexName || b.name == browseIndexName)
					return a.name == browseIndexName ? -1 : 1;
				else
					return a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })
			});
			browse.dirs.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
			for (const browseFile of browse.files)
				browseFile.size = formatSize(browseFile.size);
			for (const browseDir of browse.dirs)
				browseDir.size = formatSize(browseDir.size);
			Deno.writeTextFileSync(browsePath, JSON.stringify(browse, null, '\t'));
		}
	}

	// Build file listings for each source and save to files
	utils.logMessage('building source file lists...');
	buildLists();

	// Build archive statistics and save to file
	utils.logMessage('building statistics...');
	buildStats();

	// Save build information to files
	utils.logMessage('saving build information...');
	Deno.writeTextFileSync(pathUtils.join(tempBuildPath, 'types.json'), JSON.stringify(typeIndex, null, '\t'));
	Deno.writeTextFileSync(pathUtils.join(tempBuildPath, 'features.json'), JSON.stringify(config.buildFeatures, null, '\t'));

	// Create a directory to store old build files for deletion
	const deleteBuildPath = pathUtils.join(config.buildPath, '.delete');
	Deno.mkdirSync(deleteBuildPath, { recursive: true });

	// Move old files to deletion directory and move new files out of temporary directory
	utils.logMessage('moving files out of temp directory...');
	const buildEntries = [
		'archive95.sqlite',
		'features.json',
		'sources.json',
		'stats.json',
		'types.json',
		'lists',
		'orphans',
		'screenshots',
		'urls',
	];
	for (const buildEntry of buildEntries) {
		const buildEntryPath = pathUtils.join(config.buildPath, buildEntry);
		if (utils.getPathInfo(buildEntryPath) !== null) {
			const deleteBuildEntryPath = pathUtils.join(deleteBuildPath, buildEntry);
			Deno.renameSync(buildEntryPath, deleteBuildEntryPath);
		}
		const tempBuildEntryPath = pathUtils.join(tempBuildPath, buildEntry);
		if (utils.getPathInfo(tempBuildEntryPath))
			Deno.renameSync(tempBuildEntryPath, buildEntryPath);
	}
	Deno.removeSync(tempBuildPath);

	// Remove temporary/deletion directories
	utils.logMessage('deleting old build files...');
	Deno.removeSync(deleteBuildPath, { recursive: true });

	// We're done
	const timeElapsed = Date.now() - startTime;
	const secondsElapsed = Math.floor(timeElapsed / 1000);
	const minutesElapsed = Math.floor(secondsElapsed / 60);
	const hoursElapsed = Math.floor(minutesElapsed / 60);
	utils.logMessage(`finished in ${hoursElapsed} hours, ${minutesElapsed % 60} minutes, and ${secondsElapsed % 60} seconds`);
	Deno.exit();
})();

// Populate URL/path/screenshot indexes
function buildIndexes() {
	for (const sourceId in sources) {
		if (pathIndex[sourceId] === undefined)
			pathIndex[sourceId] = {};

		const entries = JSON.parse(Deno.readTextFileSync(pathUtils.join(config.inputPath, 'archives', sourceId + '.json')));
		for (const entry of entries) {
			// Get the entry's archival date
			const date = entry.archived !== null
				? new Date(entry.archived).toISOString().substring(0, 10)
				: sources[sourceId].archiveDate;

			const normalizedUrl = entry.url !== null ? (!entry.url.startsWith('#') ? utils.normalizeUrl(entry.url) : entry.url) : null;
			const normalizedPath = utils.normalizePath(entry.path);

			// Build entry to insert into indexes
			const indexEntry = {
				source: sourceId,
				url: entry.url,
				path: entry.path,
				normalizedUrl: normalizedUrl,
				normalizedPath: normalizedPath,
				date: date,
				archived: entry.archived,
				modified: entry.modified,
				warn: entry.warn,
				error: entry.error,
				broken: entry.broken,
				skip: entry.skip,
				offset: null,
				stats: null,
				inlinks: [],
				archive: null,
			};

			// Add entry to URL index
			if (normalizedUrl !== null && !normalizedUrl.startsWith('#')) {
				if (urlIndex[normalizedUrl] === undefined)
					urlIndex[normalizedUrl] = [];

				urlIndex[normalizedUrl].push(indexEntry);
			}

			// Add entry to path index
			// If it needs to be skipped but doesn't have a valid URL, then it's useless to us
			// (Unless the URL mode is 1, otherwise we need to know its path so we can mark it as invalid)
			if (!entry.skip || entry.url !== null || sources[sourceId].urlMode == 1)
				pathIndex[sourceId][normalizedPath] = indexEntry;
		}
	}

	for (const normalizedUrl in urlIndex) {
		const urlEntries = urlIndex[normalizedUrl];

		// Sort entries by error status, then broken status, then date, then URL
		urlEntries.sort((a, b) => {
			if (a.source == b.source && a.error != b.error)
				return a.error - b.error;
			else if (a.source == b.source && a.broken != b.broken)
				return a.broken - b.broken;
			else if (a.date != b.date)
				return utils.dateStringToNum(a.date) - utils.dateStringToNum(b.date);
			else
				return a.url.localeCompare(b.url, 'en', { sensitivity: 'base' });
		});

		// Build offsets for entries with identical sources and URLs
		const doneUrls = {};
		for (const urlEntry of urlEntries) {
			if (urlEntry.skip)
				continue;

			if (doneUrls[urlEntry.source] === undefined)
				doneUrls[urlEntry.source] = {};

			const doneSourceUrls = doneUrls[urlEntry.source];
			if (doneSourceUrls[urlEntry.url] === undefined)
				doneSourceUrls[urlEntry.url] = 1;
			else {
				urlEntry.offset = doneSourceUrls[urlEntry.url];
				doneSourceUrls[urlEntry.url]++;
			}
		}
	}

	if (config.buildFeatures.includes('screenshots')) {
		// Populate screenshot index
		for (const sourceId in sources) {
			// Not every source has screenshots
			const entriesPath = pathUtils.join(config.inputPath, 'screenshots', sourceId + '.json');
			if (!utils.getPathInfo(entriesPath)?.isFile)
				continue;

			const entries = JSON.parse(Deno.readTextFileSync(entriesPath));
			for (const entry of entries) {
				const normalizedUrl = utils.normalizeUrl(entry.url);
				if (screenshotIndex[normalizedUrl] === undefined)
					screenshotIndex[normalizedUrl] = [];

				screenshotIndex[normalizedUrl].push({
					source: sourceId,
					url: entry.url,
					path: entry.path,
					type: entry.type,
					offset: screenshotIndex[normalizedUrl].filter(screenshotEntry =>
						!screenshotEntry.skip && sourceId == screenshotEntry.source && entry.url == screenshotEntry.url
					).length || null,
				});
			}
		}
	}
}

// Create HTML files listing all entries under each source in the archive
function buildLists() {
	const sourceLists = {};

	const updateSourceList = indexEntry => {
		if (sourceLists[indexEntry.source] === undefined)
			sourceLists[indexEntry.source] = [];

		sourceLists[indexEntry.source].push(indexEntry);
	};

	// Add URLs to source lists
	for (const normalizedUrl in urlIndex) {
		for (const urlEntry of urlIndex[normalizedUrl]) {
			if (!urlEntry.skip)
				updateSourceList(urlEntry);
		}
	}

	// Add orphans to source lists
	for (const sourceId in pathIndex) {
		for (const normalizedPath in pathIndex[sourceId]) {
			const pathEntry = pathIndex[sourceId][normalizedPath];
			if (pathEntry.url === null && !pathEntry.skip)
				updateSourceList(pathEntry);
		}
	}

	// Create lists directory
	const listsDir = pathUtils.join(tempBuildPath, 'lists');
	Deno.mkdirSync(listsDir, { recursive: true });

	// Create list HTML files
	for (const sourceId in sourceLists) {
		let listHtml = `<h1>Entry Listing of ${sources[sourceId].title}</h1>\n`;
		const sourceEntries = sourceLists[sourceId];
		listHtml += sourceEntries
			.toSorted((a, b) => {
				if (a.url !== null && b.url !== null)
					return a.url.localeCompare(b.url, 'en', { sensitivity: 'base' }) || a.offset - b.offset;
				else if ((a.url !== null) != (b.url !== null))
					return a.url !== null ? -1 : 1;
				else
					return a.path.localeCompare(b.path, 'en', { sensitivity: 'base' });
			}).map(sourceEntry => {
				const linkUrl = '/view-' + sourceId + (sourceEntry.offset > 0 ? '+' + sourceEntry.offset : '') + '/' + (sourceEntry.url ?? sourceEntry.path);
				const displayUrl = utils.sanitizeInject(utils.safeDecode(sourceEntry.url ?? sourceEntry.path));
				const labels = (sourceEntry.error ? ' (error page)' : '') + (sourceEntry.broken ? ' (broken page)' : '');
				return `<a href="${linkUrl}">${displayUrl}</a>${labels}`;
			}).join('<br>\n');

		Deno.writeTextFileSync(pathUtils.join(listsDir, sourceId + '.html'), listHtml);
	}
}

// Create usable data for statistics/source pages
function buildStats() {
	const totals = {
		urls: 0,
		orphans: 0,
		textFiles: 0,
		mediaFiles: 0,
		otherFiles: 0,
		errorPages: 0,
		brokenPages: 0,
		archivedLinks: 0,
		archivedEmbeds: 0,
		unarchivedLinks: 0,
		unarchivedEmbeds: 0,
		deadendLinks: 0,
		deadendEmbeds: 0,
		unlinkedUrls: 0,
		unlinkedOrphans: 0,
		unlinkedTextFiles: 0,
		unlinkedMediaFiles: 0,
		unlinkedOtherFiles: 0,
		screenshots: 0,
	};

	const stats = {
		totals: structuredClone(totals),
		rankings: {
			domainEntryCounts: [],
			urlArchiveCounts: [],
			archivedUrlInlinkCounts: [],
			unarchivedUrlInlinkCounts: [],
			mimeTypeEntryCounts: [],
			typeSourceCounts: [],
			generatorSourceCounts: [],
			languageSourceCounts: [],
		},
		graphs: {
			all: {},
			text: {},
			media: {},
			other: {},
		},
		sources: {},
	};
	for (const sourceId in sources)
		stats.sources[sourceId] = Object.assign({ from: null, to: null }, totals);

	// Update entry/link totals for both individual sources and the entire archive
	const updateTotals = indexEntry => {
		const format = utils.getTypeFormat(indexEntry.archive.types[indexEntry.archive.types.length - 1]);

		if (!indexEntry.error && !indexEntry.broken) {
			const archiveStatField = indexEntry.url !== null ? 'urls' : 'orphans';
			const formatStatField = format + 'Files';
			stats.sources[indexEntry.source][archiveStatField]++;
			stats.sources[indexEntry.source][formatStatField]++;
			stats.totals[archiveStatField]++;
			stats.totals[formatStatField]++;
		}
		else if (indexEntry.error) {
			stats.sources[indexEntry.source].errorPages++;
			stats.totals.errorPages++;
		}
		else if (indexEntry.broken) {
			stats.sources[indexEntry.source].brokenPages++;
			stats.totals.brokenPages++;
		}

		for (const refStatField in indexEntry.stats) {
			stats.sources[indexEntry.source][refStatField] += indexEntry.stats[refStatField];
			stats.totals[refStatField] += indexEntry.stats[refStatField];
		}
		if (indexEntry.inlinks.length == 0 && !indexEntry.error && !indexEntry.broken) {
			const archiveUnlinkedField = indexEntry.url !== null ? 'unlinkedUrls' : 'unlinkedOrphans';
			const formatUnlinkedField = 'unlinked' + format[0].toUpperCase() + format.substring(1) + 'Files';
			stats.sources[indexEntry.source][archiveUnlinkedField]++;
			stats.sources[indexEntry.source][formatUnlinkedField]++;
			stats.totals[archiveUnlinkedField]++;
			stats.totals[formatUnlinkedField]++;
		}
	};

	// Update monthly entry/format totals
	const updateGraphs = indexEntry => {
		const circa = indexEntry.date.startsWith('~');
		const year = indexEntry.date.match(/^~?(\d{4})/)[1];
		const month = indexEntry.date.match(/^~?\d{4}-(\d{2})/)?.[1] ?? '12';

		const updateGraph = graphField => {
			if (stats.graphs[graphField][year] === undefined)
				stats.graphs[graphField][year] = {};
			if (stats.graphs[graphField][year][month] === undefined)
				stats.graphs[graphField][year][month] = {
					approx: 0,
					circa: 0,
				};
			stats.graphs[graphField][year][month][circa ? 'circa' : 'approx']++;
		};

		const format = utils.getTypeFormat(indexEntry.archive.types[indexEntry.archive.types.length - 1]);
		updateGraph('all');
		updateGraph(format);
	};

	// Attempt to add an entry to a specific ranking
	const updateRanking = (rankingField, maxEntries, name, count) => {
		const ranking = stats.rankings[rankingField];

		let i = 0;
		for (; i < ranking.length; i++) {
			if (count < ranking[i].count || ranking[i].count == count && name.localeCompare(ranking[i].name, 'en', { sensitivity: 'base' }) >= 0)
				break;
		}

		if (maxEntries > 0 && i == 0 && ranking.length == maxEntries)
			return;

		ranking.splice(i, 0, { name: name, count: count });
		if (maxEntries > 0 && ranking.length > maxEntries)
			ranking.shift();
	};

	// Update the date range of an entry's source based on its archival date
	const updateRange = indexEntry => {
		const sourceStats = stats.sources[indexEntry.source];
		if (indexEntry.date.length == 10) {
			const time = utils.dateStringToNum(indexEntry.date);
			if (sourceStats.from === null || time < utils.dateStringToNum(sourceStats.from))
				sourceStats.from = indexEntry.date;
			if (sourceStats.to === null || time > utils.dateStringToNum(sourceStats.to))
				sourceStats.to = indexEntry.date;
		}
	}

	const domainEntryCounts = {};
	for (const normalizedUrl in urlIndex) {
		const validUrlEntries = urlIndex[normalizedUrl].filter(urlEntry => !urlEntry.skip);

		// Update URL stats
		for (const urlEntry of validUrlEntries) {
			updateTotals(urlEntry);
			updateGraphs(urlEntry);
			updateRange(urlEntry);
		}

		// Gather data on domains and their entry counts, and update ranking of URLs by archive count
		if (validUrlEntries.length > 0) {
			const normalizedUrl = validUrlEntries[0].normalizedUrl;
			const domain = normalizedUrl.match(/^[^/]+/)[0];
			if (domainEntryCounts[domain] === undefined)
				domainEntryCounts[domain] = 0;
			domainEntryCounts[domain] += validUrlEntries.length;
			updateRanking('urlArchiveCounts', 50, normalizedUrl, validUrlEntries.length);
		}
	}

	// Update ranking of domains by entry count
	for (const domain in domainEntryCounts)
		updateRanking('domainEntryCounts', 50, domain, domainEntryCounts[domain]);

	const mimeTypeEntryCounts = {};
	for (const sourceId in pathIndex) {
		for (const normalizedPath in pathIndex[sourceId]) {
			const pathEntry = pathIndex[sourceId][normalizedPath];
			if (pathEntry.skip)
				continue;

			// Update orphan stats
			if (pathEntry.url === null) {
				updateTotals(pathEntry);
				updateGraphs(pathEntry);
				updateRange(pathEntry);
			}

			// Gather data on MIME types and their entry counts
			const mimeType = pathEntry.archive.types[0].match(/^[^;]+/)[0];
			if (mimeTypeEntryCounts[mimeType] === undefined)
				mimeTypeEntryCounts[mimeType] = 0;
			mimeTypeEntryCounts[mimeType]++;
		}
	}

	// Update ranking of MIME types by entry count
	for (const mimeType in mimeTypeEntryCounts)
		updateRanking('mimeTypeEntryCounts', 50, mimeType, mimeTypeEntryCounts[mimeType]);

	// Update screenshot totals
	for (const normalizedUrl in screenshotIndex) {
		for (const screenshot of screenshotIndex[normalizedUrl]) {
			stats.sources[screenshot.source].screenshots++;
			stats.totals.screenshots++;
		}
	}

	// Update rankings of archived/unarchived URLs by entry count
	for (const inlinksDir in inlinksIndex) {
		const inlinksEntry = inlinksIndex[inlinksDir];
		if (!inlinksEntry.isOrphan)
			updateRanking((inlinksEntry.indexEntries.length > 0 ? 'archived' : 'unarchived') + 'UrlInlinkCounts', 50, inlinksEntry.normalizedUrl, inlinksEntry.count);
	}

	const typeSourceCounts = {};
	const generatorSourceCounts = {};
	const languageSourceCounts = {};
	for (const sourceId in sources) {
		const source = sources[sourceId];

		// Gather data on source types and their frequencies
		if (typeSourceCounts[source.type] === undefined)
			typeSourceCounts[source.type] = 0;
		typeSourceCounts[source.type]++;

		// Gather data on source generators and their frequencies
		for (const generator of source.generators) {
			if (generatorSourceCounts[generator] === undefined)
				generatorSourceCounts[generator] = 0;
			generatorSourceCounts[generator]++;
		}

		// Gather data on source languages and their frequencies
		for (const language of source.languages) {
			if (languageSourceCounts[language] === undefined)
				languageSourceCounts[language] = 0;
			languageSourceCounts[language]++;
		}
	}

	// Update rankings of source types/generators/languages and their frequency
	for (const type in typeSourceCounts)
		updateRanking('typeSourceCounts', -1, type, typeSourceCounts[type]);
	for (const generator in generatorSourceCounts)
		updateRanking('generatorSourceCounts', -1, generator, generatorSourceCounts[generator]);
	for (const language in languageSourceCounts)
		updateRanking('languageSourceCounts', -1, language, languageSourceCounts[language]);

	// Reverse ranking arrays
	for (const rankingField in stats.rankings)
		stats.rankings[rankingField].reverse();

	// Save to file
	Deno.writeTextFileSync(pathUtils.join(tempBuildPath, 'stats.json'), JSON.stringify(stats, null, '\t'));
}

// Parse an entry's file data, then add to database and file tree
// Prepare an archive's file data, type and converted presentation version
// This does not depend on the state of any other archive, so it is safe to run concurrently
async function prepareFile(archive) {
	const [file, type, changed] = await getFile(archive);
	const presentation = file !== null ? await convertPresentation(file, type) : null;
	return [file, type, changed, presentation];
}

// Convert certain file formats to ones that are more broadly supported by browsers
// They will be used when presentation improvements are active
async function convertPresentation(file, type) {
	if (!config.buildFeatures.includes('presentation'))
		return null;

	const convertInputPath = getHelperPath('convin');
	const convertOutputPath = getHelperPath('convout');
	let convertCommand, doStdin = true, doStdout = true, type_p;
	switch (type) {
		case 'image/x-xbitmap': {
			// XBM to GIF
			convertCommand = ['convert', ['XBM:-', 'GIF:-']];
			type_p = 'image/gif';
			break;
		}
		case 'image/x-xpixmap': {
			// XPM to GIF
			convertCommand = ['convert', ['XPM:-', 'GIF:-']];
			type_p = 'image/gif';
			break;
		}
		case 'audio/basic':
		case 'audio/mp2':
		case 'audio/vnd.rn-realaudio':
		case 'audio/x-aifc':
		case 'audio/x-aiff': {
			// AU/MP2/RA/AIFC/AIFF to WAV
			convertCommand = ['ffmpeg', ['-y', '-i', 'pipe:', '-f', 'wav', convertOutputPath]];
			doStdout = false;
			type_p = 'audio/wav';
			break;
		}
		case 'video/mpeg':
		case 'video/quicktime':
		case 'video/vnd.avi': {
			// Work around FFmpeg failing to convert MOV files from stdin
			if (type == 'video/quicktime') {
				Deno.writeFileSync(convertInputPath, file);
				doStdin = false;
			}
			// MPG/MOV/AVI to MP4
			convertCommand = ['ffmpeg', [
				'-y', '-i', doStdin ? 'pipe:' : convertInputPath,
				'-crf', '1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac', '-f', 'mp4', convertOutputPath,
			]];
			doStdout = false;
			type_p = 'video/mp4';
			break;
		}
	}

	if (convertCommand === undefined)
		return null;

	// Perform the conversion and utilize our helper files in case we cannot use stdin or stdout
	let file_p = (doStdin
		? await inputAndExecute(file, ...convertCommand)
		: await new Deno.Command(convertCommand[0], { args: convertCommand[1], stdout: 'piped', stderr: 'piped' }).output()
	).stdout;
	if (!doStdout) {
		if (utils.getPathInfo(convertOutputPath)?.isFile)
			file_p = Deno.readFileSync(convertOutputPath);
		else
			file_p = new Uint8Array();
	}

	// Delete any conversion helper files now that we no longer need them
	if (utils.getPathInfo(convertInputPath)?.isFile)
		Deno.removeSync(convertInputPath);
	if (utils.getPathInfo(convertOutputPath)?.isFile)
		Deno.removeSync(convertOutputPath);

	return [file_p, type_p];
}

async function buildArchive(archive, targetDir, preparedFile) {
	const [file, type, changed, presentation] = preparedFile;
	if (file === null) {
		archive.indexEntry.skip = true;
		delete archive.indexEntry;
		return;
	}
	archive.size = file.byteLength;
	archive.types.push(type);
	archive.files.push('file');

	// Create the containing directory
	Deno.mkdirSync(targetDir, { recursive: true });

	// If the loaded file data was changed, copy over the raw file
	const sourcePath = pathUtils.join(Deno.cwd(), config.inputPath, 'archives', archive.source, utils.safeDecode(archive.path));
	if (changed) {
		if (config.buildFeatures.includes('symlinks'))
			Deno.symlinkSync(sourcePath, pathUtils.join(targetDir, 'raw'));
		else
			Deno.copyFileSync(sourcePath, pathUtils.join(targetDir, 'raw'));
		archive.files.push('raw');
	}

	const targetPath = pathUtils.join(targetDir, 'file');
	const decoder = new TextDecoder();
	let search;
	if (archive.types[0] == 'text/html') {
		// Initialize entry statistics
		archive.indexEntry.stats = {
			archivedLinks: 0,
			archivedEmbeds: 0,
			unarchivedLinks: 0,
			unarchivedEmbeds: 0,
			deadendLinks: 0,
			deadendEmbeds: 0,
		};

		// Decode the HTML and try to revert source-specific modifications, then extract and resolve links and save
		const html = genericizeMarkup(decoder.decode(file), archive.source, archive.path, archive.url);
		let [newHtml, injectLists, outlinkList] = buildHtmlInjectLists(html, archive);
		Deno.writeTextFileSync(targetPath, newHtml);
		Deno.writeTextFileSync(pathUtils.join(targetDir, 'inject.json'), JSON.stringify(injectLists, null, '\t'));
		archive.files.push('inject.json');

		let html_p;
		if (config.buildFeatures.includes('presentation')) {
			html_p = improvePresentation(html);
			if (html != html_p) {
				// Repeat the process above but with extra fixes for non-standard/archaic markup applied to the HTML
				[newHtml, injectLists, outlinkList] = buildHtmlInjectLists(html_p, archive);
				Deno.writeTextFileSync(targetPath + '_p', newHtml);
				Deno.writeTextFileSync(pathUtils.join(targetDir, 'inject_p.json'), JSON.stringify(injectLists, null, '\t'));
				archive.files.push('file_p', 'inject_p.json');
			}
		}

		// Build title/content text
		search = buildSearch(html_p ?? html, archive.types[0]);

		// Build inlinks
		if (config.buildFeatures.includes('inlinks'))
			buildInlinks(archive, outlinkList);

		// Update file size
		archive.size = new TextEncoder().encode(html).byteLength;
	}
	else if (archive.types[0] == 'text/javascript') {
		// Build injection list and inlinks for JavaScript files
		const script = decoder.decode(file);
		const injectLists = { code: [], links: [] };
		const outlinkList = [];
		buildScriptInjectLists(script, null, 0, null, null, null, injectLists, outlinkList, archive);
		Deno.writeTextFileSync(pathUtils.join(targetDir, 'inject.json'), JSON.stringify(injectLists, null, '\t'));
		Deno.writeTextFileSync(targetPath, script);
		archive.files.push('inject.json');
		if (config.buildFeatures.includes('inlinks'))
			buildInlinks(archive, outlinkList);
	}
	else if (archive.types[0] == 'text/css') {
		// Build injection list and inlinks for CSS files
		const style = decoder.decode(file);
		const injectLists = { links: [] };
		const outlinkList = [];
		buildInjectLinkEntriesFromStyle(style, 0, injectLists.links, outlinkList, archive);
		Deno.writeTextFileSync(pathUtils.join(targetDir, 'inject.json'), JSON.stringify(injectLists, null, '\t'));
		Deno.writeTextFileSync(targetPath, style);
		archive.files.push('inject.json');
		if (config.buildFeatures.includes('inlinks'))
			buildInlinks(archive, outlinkList);
	}
	else {
		// Save the converted version of the file, which was created by convertPresentation() during preparation
		if (presentation !== null) {
			const [file_p, type_p] = presentation;
			if (file_p.byteLength > 0) {
				Deno.writeFileSync(targetPath + '_p', file_p);
				archive.types.push(type_p);
				archive.files.push('file_p');
			}
		}

		if (!changed && config.buildFeatures.includes('symlinks'))
			Deno.symlinkSync(sourcePath, targetPath);
		else
			Deno.writeFileSync(targetPath, file);

		// If the file is text-based in its most fixed/converted form, build its content text
		const lastType = archive.types[archive.types.length - 1];
		if (utils.isTextType(lastType, true, false))
			search = buildSearch(decoder.decode(file), lastType);
	}

	// Write title/content text to file
	if (search !== undefined) {
		Deno.writeTextFileSync(pathUtils.join(targetDir, 'search.json'), JSON.stringify(search, null, '\t'));
		archive.files.push('search.json');
	}

	// Build directory browser indexes
	if (!archive.error && !archive.broken && config.buildFeatures.includes('browse'))
		buildBrowse(archive);

	// Add archive to database
	if (config.buildFeatures.includes('database'))
		insertStatement.run(
			archive.source,
			archive.url ?? archive.path,
			archive.offset,
			utils.safeDecode(archive.url ?? archive.path),
			search?.title || null,
			search?.content || null,
			utils.getTypeFormat(archive.types[archive.types.length - 1]),
			archive.url === null,
			archive.error,
			archive.broken,
		);

	// If the archive is an orphan, set its path as the URL
	if (archive.url === null)
		archive.url = archive.path;

	// Sort the file list
	archive.files.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));

	// Remove reference to index entry
	delete archive.indexEntry;
}

// Build injection list from HTML content
function buildHtmlInjectLists(html, archive) {
	const injectLists = {
		metadata: {
			index: -1,
			target: null,
		},
		navbar: {
			index: -1,
		},
		frames: [],
		code: [],
		links: [],
	};
	const outlinkList = [];
	let baseUrl = null;

	// Extract information from base tags and remove them
	html = html.replace(/<base\s+(.*?)>(?:(.*?)<\/base>)?/gis, (_, baseAttrs, baseBody) => {
		if (injectLists.metadata.target === null) {
			const targetMatch = baseAttrs.match(/target\s*=\s*((["'])(?:(?!\2|>).)+\2|[^>\s]+)/is);
			if (targetMatch !== null)
				injectLists.metadata.target = trimQuotes(targetMatch[1]);
		}

		if (baseUrl === null) {
			const hrefMatch = baseAttrs.match(/href\s*=\s*((["'])(?:(?!\2|>).)+\2|[^>\s]+)/is);
			if (hrefMatch !== null)
				baseUrl = trimQuotes(hrefMatch[1]);
		}

		return baseBody ?? '';
	});

	// If a base URL exists, ensure it is fully-formed
	if (baseUrl !== null)
		baseUrl = URL.parse(baseUrl, archive.url ?? 'http://archive95-path/' + archive.path)?.href;

	// Identify indexes of links found inside plaintext segments and JavaScript code so they can be ignored later
	const excludeIndexes = [...blankHtml(html, true).matchAll(linkExp)].map(linkMatch => linkMatch.index);
	const eventExp = /(\s+on[a-z]+\s*=\s*)(["'])((?:(?!\2).)*?)\2/gis;
	for (let eventMatch; (eventMatch = eventExp.exec(html)) !== null;) {
		for (let linkMatch; (linkMatch = linkExp.exec(eventMatch[3])) !== null;)
			excludeIndexes.push(eventMatch.index + eventMatch[1].length + 1 + linkMatch.index);
	}

	// Identify indexes of external stylesheet definitions so they can be treated as assets despite using the href attribute
	const forceAssetIndexes = [];
	const resourceExp = /(<link\s+[^>]*)href\s*=\s*(?:(["'])(?:(?!\2|>).)+\2|[^>\s]+)([^>]*>)/gis;
	const styleRelExp = /rel\s*=\s*['"]?\s*stylesheet/is;
	for (let resourceMatch; (resourceMatch = resourceExp.exec(html)) !== null;) {
		const [tagStart, tagEnd] = [resourceMatch[1], resourceMatch[3]];
		if (styleRelExp.test(tagStart) || styleRelExp.test(tagEnd))
			forceAssetIndexes.push(resourceMatch.index + tagStart.length);
	}

	let offset = 0;
	const newHtml = html.replace(linkExp, (match, attrStart, rawUrl, quoteChar, index) => {
		// Don't process the match if its index is found inside the exclusion list
		if (excludeIndexes.includes(index))
			return match;

		const url = trimQuotes(rawUrl);
		const rawUrlIndex = index - offset + attrStart.length;

		// If the URL contains JavaScript code, populate the injection lists accordingly
		const isJavaScript = /^javascript:/i.test(url);
		if (isJavaScript) {
			const codeUrl = url.substring(11);
			const codeUrlIndex = rawUrlIndex + rawUrl.indexOf(codeUrl);
			buildScriptInjectLists(codeUrl, baseUrl, codeUrlIndex, codeUrlIndex, codeUrlIndex + codeUrl.length, 'jsattr', injectLists, outlinkList, archive);
		}

		// If the URL is an anchor or has JavaScript code, add a code injection list entry indicating that a target attribute should be added
		if (url.startsWith('#') || isJavaScript) {
			injectLists.code.push({
				start: index - offset + match.length,
				end: null,
				type: 'forceself',
			});
			return match;
		}

		// Add an entry to the link injection list and update the offset based on the length of the replacement string
		const [newStr, isAnchor] = buildInjectLinkEntry(
			rawUrl, baseUrl, rawUrlIndex + 1, false, forceAssetIndexes.includes(index), false,
			injectLists.links, outlinkList, archive, attrStart, quoteChar || '"',
		);
		offset += match.length - newStr.length;

		// If the URL was resolved to an anchor, do the same thing as above but with the updated offset
		if (isAnchor)
			injectLists.code.push({
				start: index - offset + match.length,
				end: null,
				type: 'forceself',
			});
		return newStr;
	});

	// Blank commented-out markup so it doesn't get caught by any of the below regex
	const newHtmlNoComments = newHtml.replace(/<! *-+.*?-+ *>/gs, match => ' '.repeat(match.length));

	// Find index at which metadata can be inserted
	const headExp = /<head(?:er)?(?:\s.*?)?>/i;
	const headMatch = newHtmlNoComments.match(headExp);
	injectLists.metadata.index = headMatch !== null ? headMatch.index + headMatch[0].length : 0;

	// Find index at which the navbar can be inserted
	const bodyExp = /^(?:\s*(?:<(?:!DOCTYPE.*?|html|head(?:\s.*?)?>(?:(?!<(?!title|meta|link|\/)).)*?<\/head|title(?:\s.*?)?>.*?<\/title|body(?:\s.*?)?)>\s*)+)?/is;
	const bodyMatch = newHtmlNoComments.match(bodyExp);
	injectLists.navbar.index = bodyMatch !== null ? bodyMatch[0].length : 0;

	// Try to find start and end indexes of frameset and noframes elements, so each can be removed if needed
	const framesetMatches = [...newHtmlNoComments.matchAll(/(<frameset.*?>)(.*)(<\/frameset>)/gis)];
	const noframesMatches = [...newHtmlNoComments.matchAll(/(<no *frames?>)(.*?)(<\/no *frames?>|$)/gis)];

	// Populate the frame injection list with frameset indexes while making sure they don't overlap with noframes elements
	for (const framesetMatch of framesetMatches) {
		const framesetEndIndex = framesetMatch.index + framesetMatch[0].length;
		const noframesMatch = noframesMatches.find(noframesMatch => noframesMatch.index > framesetMatch.index && noframesMatch.index < framesetEndIndex);
		if (noframesMatch !== undefined) {
			injectLists.frames.push({
				start: framesetMatch.index,
				end: noframesMatch.index,
				type: 'frameset',
			});

			const noframesEndIndex = noframesMatch.index + noframesMatch[0].length;
			if (noframesEndIndex < framesetEndIndex)
				injectLists.frames.push({
					start: noframesEndIndex,
					end: framesetEndIndex,
					type: 'frameset',
				});
			else
				injectLists.frames.push({
					start: framesetEndIndex - framesetMatch[3].length,
					end: framesetEndIndex,
					type: 'frameset',
				});
		}
		else
			injectLists.frames.push({
				start: framesetMatch.index,
				end: framesetEndIndex,
				type: 'frameset',
			});
	}

	// Populate the frame injection list with noframes indexes
	for (const noframesMatch of noframesMatches) {
		injectLists.frames.push({
			start: noframesMatch.index,
			end: noframesMatch.index + noframesMatch[1].length,
			type: 'noframes',
		});

		if (noframesMatch[3] != '')
			injectLists.frames.push({
				start: noframesMatch.index + noframesMatch[0].length - noframesMatch[3].length,
				end: noframesMatch.index + noframesMatch[0].length,
				type: 'noframes',
			});
	}

	// Try to find start and end indexes of target attributes, so they can be replaced if needed
	const targetExp = /(target\s*=\s*)((["'])(?:(?!\3|>).)+\3|[^>\s]+)/gis;
	for (let targetMatch; (targetMatch = targetExp.exec(newHtml)) !== null;) {
		const targetValue = trimQuotes(targetMatch[2]);
		if (targetValue == '_self') {
			const targetIndex = targetMatch.index + targetMatch[1].length + targetMatch[2].indexOf(targetValue);
			injectLists.code.push({
				start: targetIndex,
				end: targetIndex + targetValue.length,
				type: 'selfref',
			});
		}
	}

	// Populate injection lists based on contents of script elements
	const scriptExp = /(<script(?: [^>]+)?>)(.*?)<\/script>/gis;
	for (let scriptMatch; (scriptMatch = scriptExp.exec(newHtml)) !== null;) {
		const [_, scriptOpen, scriptBody] = scriptMatch;
		const [contentIndex, startIndex, endIndex] = [scriptMatch.index + scriptOpen.length, scriptMatch.index, scriptMatch.index + scriptMatch[0].length];
		buildScriptInjectLists(scriptBody, baseUrl, contentIndex, startIndex, endIndex, 'jselem', injectLists, outlinkList, archive);
	}

	// Populate injection lists based on contents of event attributes
	for (let eventMatch; (eventMatch = eventExp.exec(newHtml)) !== null;) {
		const contentIndex = eventMatch.index + eventMatch[1].length + 1;
		const endIndex = contentIndex + eventMatch[3].length;
		buildScriptInjectLists(eventMatch[3], baseUrl, contentIndex, contentIndex, endIndex, 'jsattr', injectLists, outlinkList, archive);
	}

	// Populate the code injection list with indexes of external stylesheet definitions
	for (let resourceMatch; (resourceMatch = resourceExp.exec(newHtml)) !== null;) {
		const [tagStart, tagEnd] = [resourceMatch[1], resourceMatch[3]];
		if (styleRelExp.test(tagStart) || styleRelExp.test(tagEnd))
			injectLists.code.push({
				start: resourceMatch.index,
				end: resourceMatch.index + resourceMatch[0].length,
				type: 'css',
			});
	}

	// Populate injection lists based on contents of style elements
	const styleElemExp = /(<style(?: [^>]+)?>)(.*?)<\/style>/gis;
	for (let styleElemMatch; (styleElemMatch = styleElemExp.exec(newHtml)) !== null;) {
		const [_, styleElemOpen, styleElemBody] = styleElemMatch;
		buildInjectLinkEntriesFromStyle(styleElemBody, styleElemMatch.index + styleElemOpen.length, injectLists.links, outlinkList, archive);
		injectLists.code.push({
			start: styleElemMatch.index,
			end: styleElemMatch.index + styleElemMatch[0].length,
			type: 'css',
		});
	}

	// Populate injection lists based on contents of style attributes
	const styleAttrExp = /(\s*style\s*=\s*)((["'])(?:(?!\3|>).)+\3|[^>\s]+)/gis;
	for (let styleAttrMatch; (styleAttrMatch = styleAttrExp.exec(newHtml)) !== null;) {
		const [_, styleAttrStart, styleAttrValue] = styleAttrMatch;
		buildInjectLinkEntriesFromStyle(styleAttrValue, styleAttrMatch.index + styleAttrStart.length, injectLists.links, outlinkList, archive);
		injectLists.code.push({
			start: styleAttrMatch.index,
			end: styleAttrMatch.index + styleAttrMatch[0].length,
			type: 'css',
		});
	}

	return [newHtml, injectLists, outlinkList];
}

// Build injection list from JavaScript code
function buildScriptInjectLists(script, baseUrl, contentIndex, startIndex, endIndex, type, injectLists, outlinkList, archive) {
	// Add entry to code injection list comprising the entire JavaScript content, so it can be replaced by the server if applicable
	if (type !== null)
		injectLists.code.push({
			start: startIndex,
			end: endIndex,
			type: type,
		});

	// Blank script comments while being mindful of strings so we don't get false positives
	const scriptNoStrings = script
		.replace(/"(?:(?!(?<!\\)").)+"/g, match => ' '.repeat(match.length))
		.replace(/'(?:(?!(?<!\\)').)+'/g, match => ' '.repeat(match.length));
	const singleCommentSlices = [...scriptNoStrings.matchAll(/\/\/.*$/gm)].map(commentMatch => ({
		start: commentMatch.index,
		end: commentMatch.index + commentMatch[0].length,
		value: ' '.repeat(commentMatch[0].length),
	}));
	const multiCommentSlices = [...scriptNoStrings.matchAll(/\/\*.*?(?:\*\/|$)/gs)].map(commentMatch => ({
		start: commentMatch.index,
		end: commentMatch.index + commentMatch[0].length,
		value: ' '.repeat(commentMatch[0].length),
	}));
	const scriptNoComments = utils.replaceSlices(script, singleCommentSlices.concat(multiCommentSlices));

	// Populate the code injection list with any references to the top or parent window contexts
	if (!/var\s+(?:top|parent)\s*=/.test(scriptNoComments)) {
		const contextMatches = [...scriptNoComments.matchAll(/(?<![a-zA-Z0-9._-])(window\.|)(top|parent)(?![a-zA-Z0-9_-])/g)];
		if (contextMatches.length > 0)
			injectLists.code.push({
				start: contentIndex + scriptNoComments.match(/^\s*(?:<!-*\s*)?/s, '')[0].length,
				end: null,
				type: 'jstopdef',
			});

		for (const contextMatch of contextMatches)
			injectLists.code.push({
				start: contentIndex + contextMatch.index + contextMatch[1].length,
				end: contentIndex + contextMatch.index + contextMatch[0].length,
				type: contextMatch[2] == 'top' ? 'jstopref' : 'jsparentref',
			});
	}

	// Check for any URLs in the script and add them to the link injection list, returning whether or not any were found
	return buildInjectLinkEntriesFromScript(scriptNoComments, baseUrl, contentIndex, injectLists.links, outlinkList, archive);
}

// Add a URL within an HTML file to the link injection list
function buildInjectLinkEntry(rawUrl, baseUrl, index, preserveUrl, forceAsset, doOrigin, linkInjectList, outlinkList, archive, attrStart = '', quoteChar = '') {
	// Trim quotes from URL string and extract any excess data
	let url = trimQuotes(rawUrl);
	let urlPrefix = '';
	if (/^http-equiv/i.test(attrStart))
		urlPrefix = url.match(/^\d*[;,]? *(?:URL=)?/i)[0];
	else if (/^rectangle/i.test(attrStart))
		urlPrefix = url.match(/^ *(?:\(\d+, *\d+\) *)*/)[0];
	url = url.substring(urlPrefix.length);

	// If the link has already been designated as missing during the genericization process, then it doesn't need to be added to the injection list
	if (url == '/deadend') {
		if (archive.indexEntry.stats !== null)
			archive.indexEntry.stats.deadendLinks++;
		return [attrStart + quoteChar + urlPrefix + url + quoteChar, false];
	}

	// Try to resolve the URL to an entry in the archive
	// If base URL exists, also try with the re-targeted URL and use that unless only the original URL resolves to an archive
	let resolveUrlOutput = resolveUrl(url, archive);
	if (baseUrl !== null) {
		let url2 = URL.parse(url, baseUrl);
		if (url2 !== null) {
			if (url2.origin == 'http://archive95-path')
				url2 = url2.pathname;
			else
				url2 = url2.href;

			const resolveUrlOutput2 = resolveUrl(url2, archive);
			if (Array.isArray(resolveUrlOutput) && resolveUrlOutput[2] === null || Array.isArray(resolveUrlOutput2) && resolveUrlOutput2[2] !== null)
				resolveUrlOutput = resolveUrlOutput2;
		}
	}

	// Return immediately if the URL is resolved to an anchor
	if (!Array.isArray(resolveUrlOutput))
		return [attrStart + quoteChar + (preserveUrl ? rawUrl : resolveUrlOutput) + quoteChar, true];

	const [resolvedUrl, unresolvedUrl, resolvedSource, resolvedOffset, anchor, isOrphan, isInvalid] = resolveUrlOutput;

	// Update entry statistics accordingly
	const isAsset = forceAsset || !/^href/i.test(attrStart);
	if (archive.indexEntry.stats !== null) {
		const refStatField = (isInvalid ? 'deadend' : (resolvedSource !== null ? 'archived' : 'unarchived')) + (isAsset ? 'Embeds' : 'Links');
		archive.indexEntry.stats[refStatField]++;
	}

	// Unresolved relative links are assumed to be invalid if the source's URL mode is 2
	if (isInvalid)
		return [attrStart + quoteChar + urlPrefix + '/deadend' + quoteChar, false];

	// Create injection list entry
	linkInjectList.push({
		start: index + (preserveUrl ? rawUrl.indexOf(urlPrefix) : 0) + urlPrefix.length,
		end: preserveUrl ? index + rawUrl.length : null,
		source: resolvedSource,
		url: (preserveUrl && /^(?:https?|ftp):/i.test(unresolvedUrl) && URL.canParse(unresolvedUrl) ? unresolvedUrl : resolvedUrl).replaceAll('#', '%23') + anchor,
		offset: resolvedOffset,
		isAsset: isAsset,
		isRefresh: /^http-equiv/i.test(attrStart),
		doOrigin: doOrigin,
	});

	// If the link is valid, add it to the outlink list
	if (config.buildFeatures.includes('inlinks')) {
		const outlinkUrl = resolvedUrl.replace(/#.*$/, '');
		if (resolvedSource !== null || (/^(?:https?|ftp):/i.test(outlinkUrl) && URL.canParse(outlinkUrl))) {
			const normalizedUrl = isOrphan ? utils.normalizePath(outlinkUrl) : utils.normalizeUrl(outlinkUrl);
			const indexEntries = [];
			if (isOrphan && pathIndex[resolvedSource][normalizedUrl] !== undefined)
				indexEntries.push(pathIndex[resolvedSource][normalizedUrl])
			else if (!isOrphan && urlIndex[normalizedUrl] !== undefined)
				indexEntries.push(...urlIndex[normalizedUrl]);

			outlinkList.push({
				inlinksDir: utils.getArchiveRootDir(isOrphan ? pathUtils.join(resolvedSource, normalizedUrl) : normalizedUrl, isOrphan ? 'orphans' : 'urls', tempBuildPath),
				normalizedUrl: (isOrphan ? resolvedSource + '/' : '') + normalizedUrl,
				isOrphan: isOrphan,
				indexEntries: indexEntries,
			});
		}
	}

	// Build replacement string that cuts out the URL to be re-inserted by the server
	return [attrStart + quoteChar + (preserveUrl ? rawUrl : urlPrefix) + quoteChar, false];
}

// Identify URLs in JavaScript code and add entries to the link injection list
function buildInjectLinkEntriesFromScript(script, baseUrl, index, linkInjectList, outlinkList, archive) {
	const linkMatches = [...script.matchAll(/(?<!\+=?\s*)(\\?['"])(\s*(?:\/|[a-z]+:).*?)\1/gis)]
		.concat([...script.matchAll(/(?<=['"][^'"]*=\s*)()((?:\/|[a-z]+:)[^\s'"<>]+)[^'"]*['"]/gis)])
		.toSorted((a, b) => a.index - b.index);
	for (const linkMatch of linkMatches) {
		const [_, quoteChar, url] = linkMatch;
		buildInjectLinkEntry(url, baseUrl, index + linkMatch.index + quoteChar.length, true, false, !url.startsWith('/'), linkInjectList, outlinkList, archive);
	}

	return linkMatches.length > 0;
}

// Identify URLs in CSS code and add entries to the link injection list
function buildInjectLinkEntriesFromStyle(style, index, linkInjectList, outlinkList, archive) {
	const linkMatches = [...style.matchAll(/(url\s*\(\s*)((["'])(?:(?!\3).)+\3|[^)]+)/gis)];
	for (const linkMatch of linkMatches) {
		const [_, funcStart, rawUrl] = linkMatch;
		const url = trimQuotes(rawUrl);
		buildInjectLinkEntry(url, null, index + linkMatch.index + funcStart.length + rawUrl.indexOf(url), true, false, false, linkInjectList, outlinkList, archive);
	}
}

// Add the archive as an inlink at the supplied locations
function buildInlinks(archive, outlinkList) {
	for (const outlinkInfo of outlinkList) {
		let inlinks = [];

		// Load inlinks file if it exists, otherwise prepare directory to write it into
		const inlinksPath = pathUtils.join(outlinkInfo.inlinksDir, 'inlinks.json');
		if (!utils.getPathInfo(inlinksPath)?.isFile) {
			Deno.mkdirSync(outlinkInfo.inlinksDir, { recursive: true });
			inlinksIndex[outlinkInfo.inlinksDir] = {
				inlinksPath: inlinksPath,
				normalizedUrl: outlinkInfo.normalizedUrl,
				isOrphan: outlinkInfo.isOrphan,
				indexEntries: outlinkInfo.indexEntries,
				count: 0,
			};
			for (const indexEntry of outlinkInfo.indexEntries)
				indexEntry.inlinks.push(inlinksIndex[outlinkInfo.inlinksDir]);
		}
		else
			inlinks = JSON.parse(Deno.readTextFileSync(inlinksPath));

		// Add to inlinks file if not a duplicate
		if (!inlinks.some(inlink => archive.source == inlink.source && (archive.url ?? archive.path) == inlink.url)) {
			inlinks.push({
				source: archive.source,
				url: archive.url ?? archive.path,
				offset: archive.offset,
			});
			inlinksIndex[outlinkInfo.inlinksDir].count++;
			Deno.writeTextFileSync(inlinksPath, JSON.stringify(inlinks, null, '\t'));
		}
	}
}

// Get the title and all visible text on a page
function buildSearch(text, type) {
	const search = {
		title: null,
		content: null,
	};

	if (type == 'text/html') {
		const titleMatches = [...text.matchAll(/<title>((?:(?!<\/title>).)*?)<\/title>/gis)];
		if (titleMatches.length > 0) {
			if (titleMatches.length > 1) {
				// If there are multiple title elements, use the last one only if there aren't multiple instances of opening container tags
				// This is to prevent obviously incorrect titles on pages like the W3 server list from being used
				const containMatches = [...text.matchAll(/<(html|head|body)[\s>]/gis)];
				const doneTags = [];
				let useLastTitle = true;
				for (const containMatch of containMatches) {
					if (doneTags.includes(containMatch[1]))
						continue;

					const tagInstances = containMatches.filter(filterMatch => containMatch[1] == filterMatch[1]).length;
					if (tagInstances > 1) {
						useLastTitle = false;
						break;
					}

					doneTags.push(containMatch[1]);
				}

				search.title = titleMatches[useLastTitle ? titleMatches.length - 1 : 0][1];
			}
			else
				search.title = titleMatches[0][1];

			search.title = search.title.replace(/<.*?>/gs, ' ');
		}

		search.content = blankHtml(text);
	}
	else
		// We can't extract a title from pure text files, so just focus on the content
		search.content = text;

	for (const field in search) {
		if (search[field] === null)
			continue;

		search[field] = search[field]
			.replace(/(?:\s|&nbsp;?)+/gi, ' ').trim()
			.replaceAll('<', '&lt;')
			.replaceAll('>', '&gt;');

		if (search[field] == '')
			search[field] = null;
	}

	return search;
}

// Build file/directory listings all the way up to the domain root directory
function buildBrowse(archive) {
	// Return whichever string contains more granular usage of uppercase letters
	const getBetterString = (str1, str2) => {
		// If the strings are identical, then return immediately
		if (str1 == str2)
			return str1;

		// If one string is longer than the other for some reason, then return the longer string
		if (str1.length != str2.length)
			return str1.length > str2.length ? str1 : str2;

		// If one string is fully uppercase, then return the other string
		const letterCount = str1.replace(/[^a-z]+/gi, '').length;
		const str1UpperCount = str1.replace(/[^A-Z]+/g, '').length;
		if (str1UpperCount == letterCount)
			return str2;
		const str2UpperCount = str2.replace(/[^A-Z]+/g, '').length;
		if (str2UpperCount == letterCount)
			return str1;

		// Otherwise, simply return which string has more uppercase letters
		return str1UpperCount > str2UpperCount ? str1 : str2;
	};

	// Move up one directory without making any other modifications to the path
	// Query strings are treated as directories if attached to the root domain or a filename without dots
	const getParentDir = path => {
		if (/^\.\/[^/]*\?/.test(path))
			return path.substring(0, path.indexOf('?'));
		else
			return path.replace(/(^[^?]*)\/(.+$)/s, (_, parentDir, currentDir) => {
				const queryIndex = currentDir.search(/(?<=^[^.?]*)\?/);
				if (queryIndex != -1)
					return parentDir + '/' + currentDir.substring(0, queryIndex);
				else
					return parentDir;
			});
	};

	const isOrphan = archive.url === null;
	const normalizedUrl = isOrphan
		? pathUtils.join(archive.source, utils.normalizePath(archive.path))
		: utils.normalizeUrl(archive.url);
	const namespace = isOrphan ? 'orphans' : 'urls';

	// Split URL into segments and resolve index files to a consistent identifier to reduce complexity
	let currentDir = './' + normalizedUrl;
	const urlSegments = utils.splitUrl(archive.url ?? archive.path, isOrphan ? archive.source : null);
	const isIndex = urlSegments.length == 1 || archive.types[0] == 'text/html' && !urlSegments[urlSegments.length - 1].includes('?') && !urlSegments[urlSegments.length - 1].includes('.');
	if (!isOrphan && isIndex)
		urlSegments.push(browseIndexName);
	else
		currentDir = getParentDir(currentDir);

	// Create up to two separate listings, one containing files from just the current archive's source and the other containing files from all sources
	// The latter listing is only created if the current archive is not an orphan
	const browseNames = [`browse_${archive.source}.json`];
	if (!isOrphan)
		browseNames.unshift('browse.json');

	// Traverse up the directory tree and build listings
	let urlSegmentIndex = urlSegments.length - 1;
	let fileDone = false;
	const fileSizeDeltas = {};
	while (currentDir != '.') {
		const segmentName = urlSegments[urlSegmentIndex];
		const segmentNameLower = segmentName.toLowerCase();

		for (const browseName of browseNames) {
			// Load the listing, or initialize it if it doesn't exist yet
			const browseDir = utils.getArchiveRootDir(currentDir.substring(2), namespace, tempBuildPath);
			const browsePath = pathUtils.join(browseDir, browseName);
			let browse;
			if (utils.getPathInfo(browsePath)?.isFile)
				browse = JSON.parse(Deno.readTextFileSync(browsePath));
			else {
				browse = {
					path: [],
					dirs: [],
					files: [],
				};
				browseIndex.push(browsePath);
				Deno.mkdirSync(browseDir, { recursive: true });
			}

			// Build the path
			if (browse.path.length == 0)
				browse.path = urlSegments.slice(0, urlSegmentIndex);
			else {
				for (let i = 0; i < browse.path.length; i++)
					browse.path[i] = getBetterString(browse.path[i], urlSegments[i]);
			}

			const archiveTime = utils.dateStringToNum(archive.date);
			if (!fileDone) {
				const browseFileArchive = {
					date: archive.date,
					source: archive.source,
					url: (archive.url ?? archive.path).replaceAll('#', '%23'),
					offset: archive.offset,
				};

				// Check if a file entry already exists and update it if applicable
				let fileNotAddedYet = true;
				for (const browseFile of browse.files) {
					if (segmentNameLower != browseFile.name.toLowerCase())
						continue;

					browseFile.name = getBetterString(browseFile.name, segmentName);
					fileSizeDeltas[browseName] = 0;
					if (archiveTime < utils.dateStringToNum(browseFile.from.date)) {
						browseFile.from = browseFileArchive;
						browseFile.type = archive.types[0];
						fileSizeDeltas[browseName] = archive.size - browseFile.size;
						browseFile.size = archive.size;
					}
					if (archiveTime > utils.dateStringToNum(browseFile.to.date))
						browseFile.to = browseFileArchive;
					browseFile.count++;

					fileNotAddedYet = false;
					break;
				}

				// If a file entry doesn't exist, add it and sort
				if (fileNotAddedYet) {
					browse.files.push({
						name: segmentName,
						from: browseFileArchive,
						to: browseFileArchive,
						type: archive.types[0],
						size: archive.size,
						count: 1,
					});
					fileSizeDeltas[browseName] = archive.size;
				}
			}
			else {
				// Check if a directory entry already exists and update it if applicable
				let dirNotAddedYet = true;
				for (const browseDir of browse.dirs) {
					if (segmentNameLower != browseDir.name.toLowerCase())
						continue;

					browseDir.name = getBetterString(browseDir.name, segmentName);
					if (archiveTime < utils.dateStringToNum(browseDir.from))
						browseDir.from = archive.date;
					if (archiveTime > utils.dateStringToNum(browseDir.to))
						browseDir.to = archive.date;
					browseDir.size += fileSizeDeltas[browseName];
					browseDir.count++;

					dirNotAddedYet = false;
					break;
				}

				// If a directory entry doesn't exist, add it and sort
				if (dirNotAddedYet)
					browse.dirs.push({
						name: segmentName,
						from: archive.date,
						to: archive.date,
						size: fileSizeDeltas[browseName],
						count: 1,
					});
			}

			// Save the updated listing
			Deno.writeTextFileSync(browsePath, JSON.stringify(browse, null, '\t'));
		}

		// Move up one directory
		currentDir = getParentDir(currentDir);
		urlSegmentIndex--;
		fileDone = true;
	}
}

// Attempt to associate a relative or absolute URL with an entry in the archive, given a base entry
function resolveUrl(rawUrl, archive) {
	// Anchor links don't need to be resolved
	if (rawUrl.startsWith('#'))
		return rawUrl;

	// Extract the anchor from the URL string if it exists, and re-encode both
	let anchor = '';
	[rawUrl, anchor] = utils.splitAnchor(rawUrl);
	rawUrl = encodeURI(utils.safeDecode(rawUrl)).replaceAll('#', '%23');
	anchor = encodeURI(utils.safeDecode(anchor));

	const source = sources[archive.source];
	const isAbsolute = /^[a-z]+:/i.test(rawUrl);
	let resolvedSource = null;
	let resolvedUrl = null;
	let resolvedOffset = null;
	let unresolvedUrl = !isAbsolute ? (URL.parse(rawUrl, 'http://archive95-path/' + archive.path)?.pathname.substring(1) ?? rawUrl) : rawUrl;
	let isOrphan = false;
	let forceMissing = false;
	// Relative links under sources with non-zero URL modes are assumed to have been modified to point within the source's filesystem
	if (source.urlMode > 0 && !isAbsolute) {
		// Normalize the full path and try to retrieve its entry in the path index
		const pathEntries = pathIndex[archive.source];
		let normalizedPath = utils.normalizePath(unresolvedUrl + anchor);
		let pathEntry = pathEntries[normalizedPath];
		if (pathEntry === undefined && anchor != '') {
			// If the entry could not be retrieved, but an anchor exists, try again without the anchor in the path
			normalizedPath = utils.normalizePath(unresolvedUrl);
			pathEntry = pathEntries[normalizedPath];
		}
		else
			anchor = '';

		// Check if an entry was found in the path index
		if (pathEntry !== undefined) {
			if (pathEntry.url !== null) {
				// If the entry's associated URL is an anchor, it doesn't need to be resolved any further
				if (pathEntry.url.startsWith('#'))
					return pathEntry.url;

				// Otherwise, resolve the URL to the nearest valid archive and fetch relevant info
				const urlEntries = urlIndex[pathEntry.normalizedUrl];
				[resolvedSource, resolvedUrl, resolvedOffset] = nearestArchiveInfo(archive, urlEntries, null, normalizedPath);
				if (anchor == '' && pathEntry.url.includes('#'))
					anchor = utils.splitAnchor(pathEntry.url)[1];
			}
			else {
				// If the entry does not have an associated URL, then it is an orphan
				resolvedSource = archive.source;
				resolvedUrl = pathEntry.path;
				isOrphan = true;
				// If the entry is invalid and the URL mode is 1, then the link needs to be marked as missing
				forceMissing = source.urlMode == 1 && pathEntry.skip;
			}
		}
	}

	if (resolvedUrl === null) {
		// If the URL could not be resolved as a path within the source's filesystem, interpret it as a URL proper
		const parsedUrl = URL.parse(rawUrl, archive.url);
		if (parsedUrl !== null)
			unresolvedUrl = parsedUrl.href;

		// Check if the entry can be found in the URL index
		const normalizedUrl = utils.normalizeUrl(unresolvedUrl);
		const urlEntries = urlIndex[normalizedUrl];
		if (urlEntries !== undefined)
			// If the entry was found, resolve it to the nearest valid archive and fetch relevant info
			[resolvedSource, resolvedUrl, resolvedOffset] = nearestArchiveInfo(archive, urlEntries, unresolvedUrl);
	}

	// If the resolved URL is the same as the base URL but with an anchor, then return just the anchor
	if (anchor != '' && resolvedSource == archive.source && resolvedUrl == (archive.url ?? archive.path))
		return anchor;

	// If the unresolved URL has an added trailing slash in its parsed form, remove it
	if (unresolvedUrl.endsWith('/') && !rawUrl.endsWith('/'))
		unresolvedUrl = unresolvedUrl.slice(0, -1);

	const isInvalid = forceMissing || (source.urlMode == 2 && resolvedUrl === null && !isAbsolute);
	return [resolvedUrl ?? unresolvedUrl, unresolvedUrl, resolvedSource, resolvedOffset, anchor, isOrphan, isInvalid];
}

// Determine which entry in a set of archives for a specific URL is closest date-wise to a supplied archive
function nearestArchiveInfo(archive, compareEntries, unresolvedUrl = null, normalizedPath = null) {
	let backupUrl = null;
	if (normalizedPath !== null) {
		// If a normalized path is defined, try using it to fast-track identification of nearest archive
		// If a match is found but is invalid, take note of its URL and carry on
		const exactMatch = compareEntries.find(compareEntry => archive.source == compareEntry.source && normalizedPath == utils.normalizePath(compareEntry.path));
		if (exactMatch !== undefined) {
			if (!exactMatch.error && !exactMatch.broken && !exactMatch.skip)
				return [exactMatch.source, exactMatch.url, exactMatch.offset];
			else
				backupUrl = exactMatch.url;
		}
	}

	// Filter archive set to only include valid archives
	// If we end up with only a single archive, then we don't need to continue
	const compareEntriesNoSkip = compareEntries.filter(compareEntry => !compareEntry.skip);
	if (compareEntriesNoSkip.length == 1)
		return [compareEntriesNoSkip[0].source, compareEntriesNoSkip[0].url, compareEntriesNoSkip[0].offset];

	// Same as above, but filtered further to not include error/broken pages
	const compareEntriesNoIssues = compareEntriesNoSkip.filter(compareEntry => !compareEntry.error && !compareEntry.broken);
	if (compareEntriesNoIssues.length == 1)
		return [compareEntriesNoIssues[0].source, compareEntriesNoIssues[0].url, compareEntriesNoSkip[0].offset];

	// Now create a "definitive" filtered archive set that doesn't include error/broken pages unless those are the only pages that exist
	const compareEntriesPure = compareEntriesNoIssues.length == 0 ? compareEntriesNoSkip : compareEntriesNoIssues;

	// Loop through each archive and find the one whose date is the closest to the supplied archive
	let lowestTimeDistIndex = -1;
	if (compareEntriesPure.length > 0) {
		const archiveTime = utils.dateStringToNum(archive.date);
		let lowestTimeDistValue = -1;
		for (let i = 0; i < compareEntriesPure.length; i++) {
			const compareEntryTime = utils.dateStringToNum(compareEntriesPure[i].date);
			const timeDist = Math.abs(archiveTime - compareEntryTime);
			if (lowestTimeDistValue == -1 || timeDist < lowestTimeDistValue) {
				lowestTimeDistIndex = i;
				lowestTimeDistValue = timeDist;
			}
		}
	}

	// If an archive was not found, return null values
	// Or if an invalid archive match was found, return its URL so we at least have something to display
	if (lowestTimeDistIndex == -1)
		return [null, backupUrl, null];

	// An archive was found, but first check if its source has any other archives which share the same (normalized) URL
	// If so, perform additional tests to see which archive's URL is most similar to the original URL, and return that archive
	const nearestMatch = compareEntriesPure[lowestTimeDistIndex];
	if (unresolvedUrl !== null) {
		const compareEntriesSource = compareEntriesPure.filter(compareEntry => nearestMatch.source == compareEntry.source);
		if (compareEntriesSource.length > 1) {
			const [_, successfulOpNames] = utils.normalizeUrl(unresolvedUrl, [], true);
			if (Object.keys(successfulOpNames).length > 0) {
				const compareEntryScores = new Array(compareEntriesSource.length).fill(0);
				for (const opName in successfulOpNames) {
					const normalizedUrl = utils.normalizeUrl(unresolvedUrl, [opName]);
					for (let i = 0; i < compareEntriesSource.length; i++) {
						const compareEntry = compareEntriesSource[i];
						const normalizedUrl2 = utils.normalizeUrl(compareEntry.url, [opName]);
						if (normalizedUrl == normalizedUrl2)
							compareEntryScores[i] += successfulOpNames[opName];
					}
				}

				const mostSimilarMatch = compareEntriesSource[compareEntryScores.indexOf(Math.max(...compareEntryScores))];
				return [mostSimilarMatch.source, mostSimilarMatch.url, mostSimilarMatch.offset];
			}
		}
	}

	// Return the closest dated archive
	return [nearestMatch.source, nearestMatch.url, nearestMatch.offset];
}

// Attempt to revert source-specific markup alterations
function genericizeMarkup(html, sourceId, path, url = undefined) {
	switch (sourceId) {
		case 'cdwin': {
			// Replace error links
			html = html.replace(/[./]*blind\.html?/g, '/deadend');
			// Fix a link to GNN on the EUnet homepage
			if (path == 'EUNET/INDEX.HTM')
				html = html.replace('/magazin/www/html', '..');

			break;
		}
		case 'sgi': {
			// Fix anomaly with HTML files in the Edu/ directory
			if (path.startsWith('Edu/'))
				html = html.replace(/(?<!")\.\.\//g, '/');

			break;
		}
		case 'riscdisc': {
			if (path.startsWith('WWW_BBCNC_ORG_UK'))
				html = html.replace(
					// In bbcnc.org.uk only, the brackets are inside the link elements
					/(<a\s[^>]+>\s*(?:<[^>]+>\s*)*)\[([^\]]+)\]((?:\s*<\/[^>]+>)*\s*<\/a>)/gis,
					'$1$2$3',
				);
			else
				html = html.replace(
					// Uncomment opening link tags
					/<(?:(?:-- ?)|!(?:-- ?)?)(a\s.*?)(?: ?--)?>/gis,
					'<$1>',
				).replace(
					// Uncomment closing link tags
					/<!?-- ?\/(a)(?: ?--)?>/gi,
					'</$1>',
				).replace(
					// Remove brackets surrounding link elements
					/\[+(<a\s.*?>.*?<\/a>)\]+/gis,
					'$1',
				);
			if (path.startsWith('WWW_HOTWIRED_COM'))
				html = html.replace(
					// Replace imagemap placeholder with unarchived link notice
					/"[./]+no_imagemap\.htm"/gi,
					'"/deadend"',
				);

			break;
		}
		case 'wwcatalog': {
			html = html
				.replace(
					// Remove header
					/\n?WWC snapshot of .*\n\n<HR>/,
					'',
				).replace(
					// Fix broken image elements (variation 1)
					// Yes, this is *exactly* as stupid and arbitrary as it looks
					/<(?:A|IMG|(?=\/))([^> \n]+\.[a-zA-Z]+)"/g,
					(_, imagePath) => {
						imagePath = imagePath.replace(/^[./]+/, '').replace(/^([^/]+)\/\1\//, '$1/');

						let upDirs = 0;
						if (!url.startsWith('http://www.census.gov/')) {
							const dirDepth = url.replace(/^http:\/\/[^/]+\/?/, '').split('/').length - 1;
							if (dirDepth == 3) {
								const urlStarts = [
									'http://www.gsa.gov/',
									'http://www.ksc.nasa.gov/',
									'http://www.nsf.gov/',
									'http://www.whitehouse.gov/White_House/Cabinet/'
								];
								if (!urlStarts.some(urlStart => url.startsWith(urlStart)))
									upDirs = 2;
							}
							else if (dirDepth == 4) {
								if (url.startsWith('http://cuiwww.unige.ch/'))
									upDirs = 2;
								else
									upDirs = 3;
							}
							else if (dirDepth == 5)
								upDirs = 4;
						}

						return '<IMG SRC="' + (upDirs > 0 ? '../'.repeat(upDirs) : '/') + imagePath + '"';
					},
				).replace(
					// Fix broken image elements (variation 2)
					/<A HREF="([^">]+\.gif)"([^>]*)><\/A>/g,
					(_, imageUrl, attrs) => {
						if (imageUrl.startsWith('http://')) {
							const trimmedUrl = imageUrl.substring(7);
							const domain = trimmedUrl.substring(0, trimmedUrl.indexOf('/'));
							if (!domain.includes('.') || domain.endsWith('.gif'))
								imageUrl = '/' + trimmedUrl;
							else
								imageUrl = new URL(imageUrl.replace(/([^/]+\/[^/]+$)/, '../../$1')).href;
						}

						return `<IMG SRC="${imageUrl}"${attrs}>`;
					},
				).replace(
					// Fix mailto links
					/(mailto:)\/\/[^@]+\//gi,
					'$1',
				);

			// Fix broken URLs
			const absDir = url.replace(/[^/]+\/*$/, '');
			const relDir = new URL(url).pathname.substring(1).replace(/[^/]+\/*$/, '');
			const slices = [];
			for (let linkMatch; (linkMatch = linkExp.exec(html)) !== null;) {
				const [_, attrStart, rawUrl] = linkMatch;
				const trimmedUrl = trimQuotes(rawUrl);
				const trimmedUrl2 = trimmedUrl.replace(/^(http:\/\/[^/]+):80/i, '$1');

				let fixedUrl;
				if (relDir.length > 0 && trimmedUrl.startsWith(relDir))
					fixedUrl = '/' + trimmedUrl;
				else if (relDir.length > 0 && trimmedUrl.startsWith(absDir + relDir))
					fixedUrl = '/' + trimmedUrl.substring(absDir.length);
				else if (relDir.length > 0 && trimmedUrl2.startsWith(absDir + relDir))
					fixedUrl = '/' + trimmedUrl2.substring(absDir.length);
				else if (new RegExp(`^${RegExp.escape(absDir)}\\s+`).test(trimmedUrl))
					fixedUrl = trimmedUrl.substring(absDir.length).trimStart();

				if (fixedUrl !== undefined)
					slices.push({
						start: linkMatch.index + attrStart.length + rawUrl.indexOf(trimmedUrl),
						end: linkMatch.index + attrStart.length + rawUrl.indexOf(trimmedUrl) + trimmedUrl.length,
						value: fixedUrl,
					});
			}
			if (slices.length > 0)
				html = utils.replaceSlices(html, slices);

			// Remove stray comment closing sequences
			const closeMatch = html.match(/>\.?(\s*(?:-->)+)/);
			if (closeMatch !== null) {
				const openMatch = html.match(/<!--/);
				if (openMatch === null || openMatch.index > closeMatch.index) {
					const closeIndex = closeMatch.index + (closeMatch[0].length - closeMatch[1].length);
					html = html.substring(0, closeIndex) + html.substring(closeIndex + closeMatch[1].length);
				}
			}

			break;
		}
		case 'einblicke': {
			html = html.replace(
				// Remove footer
				/\n?<hr>\n?Original: .*? \[\[<a href=".*?">Net<\/a>\]\]\n?$/im,
				'',
			).replace(
				// Replace image link placeholders
				/(?!<img .*?src=)"[./]*(?:teufel|grey)\.gif"(?: alt="\[defekt\]")?/gis,
				'"/deadend"',
			).replace(
				// Replace non-link image placeholders and remove added link
				/<a href="[^\n"]*?">(<img [^\n]*?src=)"[./]*link\.gif" alt="\[image\]"(.*?>)<\/a>/gis,
				'$1"/deadend"$2',
			).replace(
				// Remove broken page warning
				/^<html><body>\n?<img src=".*?noise\.gif">\n?<strong>Vorsicht: Diese Seite k&ouml;nnte defekt sein!<\/strong>\n?\n?<hr>\n?/gi,
				'',
			).replace(
				// Update placeholder for missing forms
				/<p>\n?<strong>Hier sollte eigentlich ein Dialog stattfinden!<\/strong>\n?\[\[<a href=".*?">Net<\/a>\]\]\n?<p>\n?/gi,
				'<p>[[ Unarchived form element ]]</p>',
			).replace(
				// Move external links to original link element
				/(?<=<a (?:(?!<\/a>).)*?href=")[./]*fehler.htm("(?:(?!<\/a>).)*?<\/a>) \[\[<a href="(.*?)">Net<\/a>\]\]/gis,
				'$2$1',
			).replace(
				// Handle extreme edge cases where an error link doesn't have an accompanying external link
				/(?<=<a .*?href=")[./]*fehler.htm(?=".*?>.*?<\/a>)/gis,
				'/deadend',
			);

			break;
		}
		case 'chipfun':
		case 'chipspiele': {
			// Remove base directory definition
			html = html.replace(/^<base href=".*?">\n/, '');
			break;
		}
		case 'chipnet': {
			html = html
				// Remove added empty comments
				.replaceAll('<!-- -->', '')
				// Remove broken containing directories from links
				.replace(linkExp, (_, attrStart, url) => {
					url = trimQuotes(url);
					const dirMatch = url.match(/\/[a-z]+:/i);
					if (dirMatch !== null)
						url = url.substring(dirMatch.index + 1);

					return attrStart + '"' + url.replace(/~.+?\/~/, '~') + '"';
				});

			break;
		}
		case 'pcpress': {
			// Attempt to fix broken external links
			const links = getLinks(html, url).filter(link => link.hasHttp && URL.canParse(link.rawUrl)).toSorted((a, b) => a.index - b.index);
			for (const link of links) {
				link.url = link.rawUrl;
				const httpExp = /^http:(?=\/?[^/])/i;
				if (httpExp.test(link.url))
					link.url = URL.parse(link.url.replace(httpExp, ''), link.baseUrl)?.href ?? link.url;

				const badDomainExp = /(?<=http:\/\/)[^./]+(?=\/)/i;
				if (link.baseUrl !== undefined && badDomainExp.test(link.url))
					link.url = URL.parse(
						link.url.replace(/^http:\/\/.*?\//i, '/'),
						link.baseUrl.replace(/(?<=http:\/\/).*?(?=\.)/i, link.url.match(badDomainExp)[0])
					)?.href ?? link.url;

				link.url = (URL.parse(link.url)?.href
					.replace(/(?<![a-z]+:)\/\//i, '/')
					.replace(/(?<=\.html?)\/$/i, '')
				) ?? link.url;

				const badAnchorExp = /(?<=#[^/]+)\//i;
				const badExtensionExp = /(?<=\.(html?|cgi|gif))\//i;
				const hasBadAnchor = badAnchorExp.test(link.url);
				const hasBadExtension = badExtensionExp.test(link.url);
				if (hasBadAnchor || hasBadExtension) {
					const splitIndex = link.url.search(hasBadAnchor ? badAnchorExp : badExtensionExp);
					const before = link.url.substring(0, splitIndex);
					const after = link.url.substring(splitIndex + 1);
					link.url = URL.parse(after, before)?.href ?? link.url;
				}
			}

			// Inject fixed links into markup
			html = utils.replaceSlices(html, links.filter(filterLink => filterLink.url != filterLink.rawUrl).map(mapLink => ({
				start: mapLink.index,
				end: mapLink.index + mapLink.fullMatch.length,
				value: `${mapLink.attribute}"${mapLink.url}"`,
			})));

			break;
		}
		case 'roteiro': {
			html = html
				// Fix file URLs
				.replaceAll('file:/http/', '../../')
				// Replace error links
				.replace(/"?\.\.\/\.\.\/dium.htm"?/g, '"/deadend"')
				// Fix broken port injects (what even is this?)
				.replace(/<(:[78]0)/g, '$1/<');

			break;
		}
		case 'pcmedia26':
		case 'pcmedia27':
		case 'pcmedia31': {
			html = html
				// Remove added empty comments
				.replaceAll('<!-- -->', '')
				// Remove blink elements around opening link tags
				.replace(/<BLINK>(<[Aa] [^>]+>)<\/BLINK>/g, '$1')
				// Replace remnants of disabled links with dead-end link
				.replace(/(<[a-z]+\s+(?:[^>]+\s)?)(h)(\s|>)/gi, (_, before, h, after) => before + (h == 'h' ? 'href' : 'HREF') + '="/deadend"' + after)
				// Replace image placeholders with dead-end link
				.replace(/MEDIA\/NOTFOUND\.GIF(?: icon\.gif)?/g, '/deadend')
				// Fix broken PICS labels
				.replace(/<META http-equiv="PICS-Label" content='[^>\n]+/, match => match + (match.endsWith(' r (n 0 ') ? 's 0 v 0 l 0)' : '') + ")'>");

			break;
		}
		case 'netcontrol':
		case 'inetcontrol': {
			// Remove injected script that exists on exactly one page
			if (sourceId == 'netcontrol' && path == 'archive-b/ba1/index.shtml')
				html = html
					.replace(/\n?<script [^>]*src="\/archived.js".*?>/, '')
					.replace(/ onLoad="shownew\('\/'\)"/, '');
			// Fix incorrect file paths on some pages
			if (sourceId == 'inetcontrol')
				html = html.replace(/(?:nomorehere\/404\/sorry|file:\/\/)\/[^"]+\//g, '');

			// Reverse encryption of email strings
			const decodeEmail = encodedEmail => {
				const bytes = encodedEmail.match(/.{1,2}/g).map(byte => parseInt(byte, 16));
				return bytes.slice(1).map(byte => String.fromCharCode(byte ^ bytes[0])).join('');
			};

			html = html.replace(
				// Remove injected CloudFlare scripts (variation 1)
				/<script [^>]*src="[^"]+\/cloudflare-static\/[^"]+"[^>]*><\/script>/g,
				'',
			).replace(
				// Remove injected CloudFlare scripts (variation 2)
				/<script [^>]*data-cf-beacon='[^']+'[^>]*><\/script>/g,
				'',
			).replace(
				// Remove indicators of modified script elements
				/ type="[0-9a-f]{24}-text\/javascript"/g,
				'',
			).replace(
				// Revert altered mouse event attributes
				/if \(!window.__cfRLUnblockHandlers\) return false; /g,
				'',
			).replace(
				// Remove indicators of modified mouse event attributes
				/ data-cf-modified-[0-9a-f]{24}-=""/g,
				'',
			).replace(
				// Restore encrypted plaintext emails
				/<(?:span|template|a href="\/cdn-cgi\/l\/email-protection") class="__cf_email__" data-cfemail="([0-9a-f]+)">\[email&#160;protected\]<\/(?:span|template|a)>/g,
				(_, encodedEmail) => decodeEmail(encodedEmail),
			).replace(
				// Restore encrypted mailto links
				/"\/cdn-cgi\/l\/email-protection#([0-9a-f]+)"/g,
				(_, encodedEmail) => `"mailto:${decodeEmail(encodedEmail)}"`,
			).replace(
				// Remove injected ads
				/<script[^>]+> <!--var dd=document;.*?--><\/script>/gs,
				'',
			).replace(
				// Remove ad-related comments
				/<!-- (?:GOCLICK\.COM |END OF )POP-UNDER CODE(?: V1)? -->/g,
				'',
			).replace(
				// Remove script at beginning of some files
				/<script src="\/__utm.js"><\/script>/g,
				'',
			).replace(
				// Remove header comment
				/^<!-- Netcontrol preface \/\/-->/gm,
				'',
			).replace(
				// Revert altered title tags
				/<title>NetControl.net Archive of ::(.*?)<\/(title)>/gis,
				'<$2>$1</$2>',
			).replace(
				// Remove title tags that were replaced with file paths
				/(?:\n *)?<title>\\Stuff\\.*?<\/title>/gi,
				'',
			).replace(
				// Remove metadata tag
				/(?:\n *)?<META NAME="GENERATOR" CONTENT="Mozilla\/.*?">/gim,
				'',
			).replace(
				// Remove indents before header elements
				/(<head>)(.*?)(<\/head>)/gis,
				(_, headOpen, headBody, headClose) => headOpen + headBody.replace(/^ +/gm, '') + headClose,
			).replace(
				// Remove header message
				/(?:<body[^>]+>)?<p align="center">Archived Pages from 20th Century!!<center>\n?<br>(?:<!--#include virtual="[^"]+" -->|File not found\.)?\n?<BR>/gs,
				'',
			).replace(
				// Remove extra space in body tags
				/<body ( [^>]+)?>/g,
				'<body$1>',
			).replace(
				// Remove footer HTML (variation 1)
				/<center><br><br><p align="center"><!-- Netcontrol footer \/\/-->/g,
				'',
			).replace(
				// Remove footer HTML (variation 2)
				/<br><center><br>(?:<!--#include virtual=".*?" -->|File not found\.)?\n?<BR><img src="[^"]+\/okto-banner.gif" border=0><\/a>/g,
				'',
			).replace(
				// Fix broken select elements
				/(<select(?:\s+[^>]+)?>)(.*?)(<\/select>)/gis,
				(match, selectOpen, selectBody, selectClose) => {
					const elemMatches = [...selectBody.matchAll(/(?:<(?!option)[a-z]+(?:\s+[^>]*)?>\s*)+/gis)];
					if (elemMatches.length == 0)
						return match;

					const slices = [];
					for (const elemMatch of elemMatches) {
						const elemBodyIndex = elemMatch.index + elemMatch[0].length;
						if (elemBodyIndex == selectBody.length)
							continue;

						const closeTags = elemMatch[0].match(/(?<=<)[a-z]+/gi).toReversed().map(tagName => '</' + tagName + '>').join('');
						const trimmedSelectBody = selectBody.substring(elemBodyIndex);
						const closeIndex = trimmedSelectBody.indexOf(closeTags);
						const elemBody = closeIndex != -1 ? trimmedSelectBody.substring(0, closeIndex) : trimmedSelectBody;
						const optionMatch = elemBody.match(/<option/i);
						if (optionMatch === null)
							continue;

						slices.push({
							start: elemBodyIndex + optionMatch.index,
							end: null,
							value: closeTags,
						});

						if (closeIndex != -1)
							slices.push({
								start: elemBodyIndex + closeIndex,
								end: elemBodyIndex + closeIndex + closeTags.length,
								value: '',
							});
					}

					return slices.length > 0
						? selectOpen + utils.replaceSlices(selectBody, slices) + selectClose
						: match;
				},
			).replace(
				// Remove tags surrounding comments
				/((?:<[a-z]+>)+)(<!\s*-(?:(?!-\s*>).)*?-\s*>)((?:<\/[a-z]+>)+)/gis,
				(_, startTags, comment, endTags) => {
					const splitStartTags = startTags.split(/(?<=>)(?=<)/).toReversed();
					const splitEndTags = endTags.split(/(?<=>)(?=<)/);
					const tagCount = Math.min(splitStartTags.length, splitEndTags.length);
					for (let i = 0; i < tagCount; i++) {
						const startTagName = splitStartTags[i].match(/<([a-z]+)>/i)[1];
						const endTagName = splitEndTags[i].match(/<\/([a-z]+)>/i)[1];
						if (startTagName == endTagName) {
							if (/^(?:style|script)$/i.test(startTagName))
								break;

							splitStartTags.splice(i, 1);
							splitEndTags.splice(i, 1);
							if (splitStartTags.length == 0 || splitEndTags.length == 0)
								break;
							else
								i--;
						}
						else
							break;
					}

					return splitStartTags.toReversed().join('') + comment + splitEndTags.join('');
				},
			);

			// Fix images on pages with base URL
			if (baseExp.test(html))
				html = html.replace(linkExp, (_, attrStart, url) => {
					if (/^(?:src|background)/i.test(attrStart))
						url = `"${trimQuotes(url.substring(url.lastIndexOf('/') + 1))}"`;
					return attrStart + url;
				});

			// Replace HTTPS links with HTTP
			html = html.replaceAll('https://', 'http://');

			break;
		}
		case 'cdweb': {
			// Remove URLs from usemap attributes
			html = html.replace(/(usemap=")[^"#]+/gi, '$1');
			break;
		}
		case 'amigaplus': {
			// Convert CD-ROM local links into path links
			html = html.replaceAll('file:///d:/Amiga_HTML/', '/');
			break;
		}
		case 'netonacd': {
			html = html.replace(
				// Move URLs back to their original attributes where applicable
				/([a-z]+\s*=\s*)(["'])((?:(?!\2|>).)+)\2\s*(tppabs="([^">]*?)")(?:\s*\4)?/gis,
				(_, attrStart, quoteChar, path, __, url) => {
					path = trimQuotes(path);
					if (url == 'error')
						url = '/deadend';
					let urlPrefix = '';
					if (/^content/i.test(attrStart))
						urlPrefix = path.match(/^\d*[;,]? *(?:URL=)?/i)[0];
					else if (/^rectangle/i.test(attrStart))
						urlPrefix = path.match(/^ *(?:\(\d+, *\d+\) *)*/)[0];
					return attrStart + quoteChar + urlPrefix + url + quoteChar;
				}
			).replace(
				// Remove any remaining ttpabs attributes
				/\s*tppabs="[^">]*?"/gis,
				'',
			);

			break;
		}
	}

	return html;
}

// Attempt to fix invalid/deprecated/non-standard markup
function improvePresentation(html) {
	// Fix attributes with missing end quote
	// This is done by meticulously checking if the value is overflowing and then determining the index at which to insert an end quote
	const quoteExp = /(<[a-z0-9-]+\s+(?:[a-z0-9-]+(?:\s*=\s*(?:"[^"]*"\s*|[^>"\s]+\s+)|\s+))*[a-z0-9-]+\s*=\s*")([^"]*[<>][^"]*|\s*[^"=][^"]*=\s*)("|$)/gis;
	let keepGoing;
	do {
		keepGoing = false;
		html = html.replace(quoteExp, (_, before, value, after) => {
			let trimmedValue = value;

			// Check for greater than/less than symbols and trim them out if there are also newlines or if the string ends with the start of an attribute
			const symbolMatch = trimmedValue.match(/\s*[<>]/);
			const attrStartExp = /\s+[a-z0-9-]+\s*=\s*$/i;
			let attrStartMatch = trimmedValue.match(attrStartExp);
			if (symbolMatch !== null && (trimmedValue.includes('\n') || attrStartMatch !== null)) {
				trimmedValue = trimmedValue.substring(0, symbolMatch.index);
				attrStartMatch = trimmedValue.match(attrStartExp);
			}

			// Check for the start of an attribute and trim it out
			if (attrStartMatch !== null)
				trimmedValue = trimmedValue.substring(0, attrStartMatch.index);

			// Check for any complete unquoted attribute definitions and trim them out
			const attrExp = /\s+[a-z0-9-]+\s*=\s*[^<>"\s]+\s*$/i;
			for (let attrMatch; (attrMatch = attrExp.exec(trimmedValue)) !== null;)
				trimmedValue = trimmedValue.substring(0, attrMatch.index);

			// Check for an ending single quote and trim it out
			const singleQuoteMatch = trimmedValue.match(/(?<=^[^']+)'\s*$/);
			if (singleQuoteMatch !== null)
				trimmedValue = trimmedValue.substring(0, singleQuoteMatch.index);

			// If the value was trimmed, use the trimmed value's length to determine where to insert the end quote
			let newValue = value;
			if (trimmedValue.length < value.length) {
				newValue = value.substring(0, trimmedValue.length) + '"' + value.substring(trimmedValue.length);
				keepGoing = true;
			}

			// Return the new string with an end quote inserted (or not)
			return before + newValue + after;
		});
	}
	while (keepGoing);

	html = html.replace(
		// Fix closing title tags with missing slash
		/<(title)>((?:(?!<\/title>).)*?)<(title)>/gis,
		'<$1>$2</$3>',
	).replace(
		// Remove spaces from comment closing sequences
		/(<! *-+(?:(?!<! *-+).)*?-+) +>/gs,
		'$1>',
	).replace(
		// Fix single-line comments with missing closing sequence
		/<!( *-+)([^<\n]+)(?<!-+ *)>(?!(?:(?!<! *-+).)*?-->)/gs,
		'<!$1$2-->',
	).replace(
		// Fix multi-line comments with missing closing sequence
		/<!( *-+)([^<]+)(?<!-+ *)>(?!(?:(?!<! *-+).)*?-+>)/gs,
		'<!$1$2-->',
	).replace(
		// Fix non-standard <marquee> syntax
		/<(marquee) +text *= *"(.*?)".*?>/gis,
		'<$1>$2</$1>',
	).replace(
		// Add missing closing tags to link elements
		/(<(a)\s(?:(?!<\/a>).)*?>(?:(?!<\/a>).)*?)(?=<a\s)/gis,
		'$1</$2>',
	).replace(
		// Add missing "s" to <noframe> elements
		/(<\/?)(no) ?(frame)(>)/gi,
		(_, start, no, frame, end) => start + no + frame + (frame == frame.toUpperCase() ? 'S' : 's') + end,
	);

	// Try to fix any remaining comments with missing closing sequences
	if (/<! *-/.test(html) && !/- *>/.test(html))
		html = html.replace(/<!( *-.*$)/gm, '<!$1-->');

	// Replace <isindex> with plain HTML resembling its appearance in old versions of Netscape/Firefox
	// This is because modern browsers don't render <isindex> at all
	const isindexExp = /<isindex.*?>/gis;
	for (let match; (match = isindexExp.exec(html)) !== null;) {
		const isindex = match[0];
		const matchPrompt = isindex.match(/prompt *= *(".*?"|[^ >]+)/is);
		const matchAction = isindex.match(/action *= *(".*?"|[^ >]+)/is);

		let formStart = '';
		let formEnd = '';
		let prompt = 'This is a searchable index. Enter search keywords: ';
		if (matchPrompt !== null) {
			prompt = trimQuotes(matchPrompt[1]);
			if (!prompt.endsWith(' '))
				prompt += ' ';
		}
		if (matchAction !== null) {
			formStart = `<form action="${trimQuotes(matchAction[1])}">`;
			formEnd = '</form>';
		}

		html = html.substring(0, isindexExp.lastIndex - isindex.length)
			+ formStart + '<hr>' + prompt + '<input><hr>' + formEnd
			+ html.substring(isindexExp.lastIndex);
	}

	return html;
}

// Find and return links in the given markup, without performing any operations
// TODO: Get rid of this eventually
function getLinks(html, baseUrl = undefined) {
	const baseMatch = html.match(baseExp);
	if (baseMatch !== null)
		baseUrl = trimQuotes(baseMatch[1]);

	const links = [];
	for (let linkMatch; (linkMatch = linkExp.exec(html)) !== null;) {
		let attribute = linkMatch[1];
		let rawUrl = trimQuotes(linkMatch[2]);
		let doQuotes = true;
		if (/^http-equiv/i.test(attribute)) {
			const urlPrefix = rawUrl.match(/^\d*[;,]? *(?:URL=)?/i)[0];
			attribute += '"' + urlPrefix;
			rawUrl = rawUrl.substring(urlPrefix.length);
			doQuotes = false;
		}

		// Anchor, missing, and non-HTTP links should be ignored
		const hasHttp = /^https?:/i.test(rawUrl);
		if (rawUrl.startsWith('#') || /^\/deadend$/.test(rawUrl) || (!hasHttp && /^[a-z]+:/i.test(rawUrl)))
			continue;

		links.push({
			fullMatch: linkMatch[0],
			attribute: attribute,
			rawUrl: rawUrl,
			baseUrl: baseUrl || undefined,
			index: linkMatch.index,
			hasHttp: hasHttp,
			doQuotes: doQuotes,
		});
	}

	return links;
}

// Retrieve a file's data and parse it
async function getFile(archive) {
	// Make sure the file exists, otherwise return an empty byte array
	const filePath = pathUtils.join(config.inputPath, 'archives', archive.source, utils.safeDecode(archive.path));
	const fileInfo = utils.getPathInfo(filePath);
	if (fileInfo === null || !fileInfo.isFile || fileInfo.size == 0)
		return [null, null, false];

	// Load the file and shrink it if necessary
	let file = Deno.readFileSync(filePath);
	let changed = false;
	const override = overrides[archive.source + '/' + archive.path];
	if (override !== undefined && (override.start !== null || override.end !== null)) {
		file = file.subarray(override.start || 0, override.end || undefined);
		changed = true;
	}

	const decoder = new TextDecoder();
	const encoder = new TextEncoder();

	if (archive.source == 'pcpress') {
		// PC Press Internet CD has a <meta> element inserted at the top of nearly all text files, HTML or otherwise
		const text = decoder.decode(file);
		const metaMatch = text.match(/^<META name="download" content=".*?">\n/s);
		if (metaMatch !== null) {
			const encodedMatch = encoder.encode(metaMatch[0].replace(/\uFFFD/g, ' '));
			file = file.subarray(encodedMatch.length);
			changed = true;
		}
	}
	else if (archive.source == 'roteiro') {
		// A Internet em CD-ROM has header and footer HTML inserted in even non-text files
		const text = decoder.decode(file);
		let start, end;

		// Find indexes of where actual file contents start and end, excluding header/footer HTML
		const headerMatch = text.match(/^(?:<a name = \d+>\r?\n)?HTTP(?:\/(?:\*|[\d.]+))? \d{3} .*\r?\n(?:[^ :]+: .*\r?\n)+\r?\n/i);
		if (headerMatch !== null) {
			const encodedMatch = encoder.encode(headerMatch[0].replace(/\uFFFD/g, ' '));
			start = encodedMatch.length;
		}
		else {
			const headerMatch2 = text.match(/^<a name = \d+>\r?\n/i);
			if (headerMatch2 !== null) {
				const encodedMatch = encoder.encode(headerMatch2[0].replace(/\uFFFD/g, ' '));
				start = encodedMatch.length;
			}
		}
		const footerMatch = text.match(/(?:<hr>)?\r?\n<h6>Internet URL-\r?\n <a href=.*?>.*?<\/a> <\/h6>\r?\n*$/);
		if (footerMatch !== null) {
			const encodedMatch = encoder.encode(footerMatch[0].replace(/\uFFFD/g, ' '));
			end = file.length - encodedMatch.length;
		}

		// Shrink the byte array accordingly
		if (start !== undefined || end !== undefined) {
			file = file.subarray(start || 0, end);
			changed = true;
		}
	}

	let type = null;

	// First, check if a type override exists or if the file is an error page (the latter are always HTML)
	const overrideEntry = overrides[archive.source + '/' + archive.path];
	if (overrideEntry !== undefined && overrideEntry.type !== null)
		type = overrideEntry.type;
	else if (archive.error)
		type = 'text/html';

	// Check if the file is multipart and build the appropriate type if so
	// TODO: Figure out why this doesn't seem to work
	const mixedMatch = decoder.decode(file).match(/^[\r\n]*--(.+)\r?\nContent-type:/i);
	if (mixedMatch !== null) {
		const boundary = mixedMatch[1].includes(' ') ? '"' + mixedMatch[1] + '"' : mixedMatch[1];
		type = 'multipart/x-mixed-replace;boundary=' + boundary;
	}

	let converted = false;
	if (type === null) {
		const typeField = archive.source + '/' + archive.path;
		if (typeIndex[typeField] === undefined) {
			const mimeFilePath = getHelperPath('mimefile');
			if (changed)
				Deno.writeFileSync(mimeFilePath, file);

			if (config.buildFeatures.includes('smartTypes')) {
				// Query candidates for the file's type using several different methods
				const urlExtMatch = URL.parse(archive.url)?.pathname.match(/[^/]+(\.[^/.]+)$/i);
				const typePromises = [
					new Deno.Command('file', { args: ['-b', '--mime-type', changed ? mimeFilePath : filePath], stdout: 'piped' }).output(),
					new Deno.Command('mimetype', { args: ['-b', filePath], stdout: 'piped' }).output(),
					urlExtMatch
						? getExtType(urlExtMatch[1])
						: new ArrayBuffer(), // This will eventually resolve to null
				];

				const [rawType, pathType, urlType] = (await Promise.all(typePromises)).map(type => decoder.decode(type.stdout).trim() || null);
				const [magicType, chosenType] = [null, null];
				typeIndex[typeField] = { rawType, magicType, pathType, urlType, chosenType };
			}
			else {
				// If smart type detection is disabled, rely solely on the file command to guess a file's type
				const rawType = decoder.decode(Deno.spawnAndWaitSync('file', ['-b', '--mime-type', changed ? mimeFilePath : filePath]).stdout).trim();
				const [magicType, pathType, urlType, chosenType] = [null, null, null, null];
				typeIndex[typeField] = { rawType, magicType, pathType, urlType, chosenType };
			}

			if (changed)
				Deno.removeSync(mimeFilePath);
		}

		const typeEntry = typeIndex[typeField];
		if (config.buildFeatures.includes('smartTypes')) {
			// If the raw type is text-based, re-encode the file to slightly increase the odds of getting a trustworthy magic type
			if (utils.isTextType(typeEntry.rawType)) {
				file = await convertText(file, filePath, archive);
				[changed, converted] = [true, true];
			}

			// Get the magic type if not already cached
			if (typeEntry.magicType === null)
				typeEntry.magicType = decoder.decode((await inputAndExecute(file, 'mimetype', ['-b', '--stdin'])).stdout).trim();

			// Use the information we've gathered to determine the most appropriate MIME type
			type = mimeType(file, typeEntry);
		}
		else
			// Just post-process the raw type if smart type detection is disabled
			type = fixType(typeEntry.rawType);

		// This serves no purpose except to make my life easier
		typeEntry.chosenType = type;
	}

	// If the final determined type is text-based and we didn't re-encode the file earlier, do it now
	if (!converted && utils.isTextType(type)) {
		file = await convertText(file, filePath, archive);
		changed = true;
	}

	// Fix weirdly-formatted GIFs present in The Risc Disc Volume 2
	if (archive.source == 'riscdisc' && type == 'image/gif') {
		file = (await inputAndExecute(file, 'convert', ['GIF:-', '+repage', 'GIF:-'])).stdout;
		changed = true;
	}

	return [file, type, changed];
}

// Query the MIME type of a bare file extension
// The result only depends on the extension, so cache it to avoid spawning the (slow) mimetype command for every file
function getExtType(ext) {
	if (!extTypeCache.has(ext))
		extTypeCache.set(ext, new Deno.Command('mimetype', { args: ['-b', ext], stdout: 'piped' }).output());
	return extTypeCache.get(ext);
}

// Run a function on each item of a list ahead of time, keeping up to a certain amount of results pending at once
// Results are retrieved one at a time with next(), in the same order as the list
function createPrefetcher(items, fn, limit) {
	const pending = [];
	let index = 0;
	const fill = () => {
		while (index < items.length && pending.length < limit) {
			const promise = fn(items[index++]);
			// Avoid unhandled rejection errors for results that have not been retrieved yet; they are still thrown by next()
			promise.catch(() => {});
			pending.push(promise);
		}
	};
	return {
		next() {
			fill();
			const promise = pending.shift();
			fill();
			return promise;
		},
	};
}

// Identify the encoding of a piece of text, convert it to UTF-8 and normalize newlines
async function convertText(file, filePath, archive) {
	const decoder = new TextDecoder();

	// World Wide Web Directory files are double-encoded
	if (archive.source == 'wwwdir')
		file = (await inputAndExecute(file, 'iconv', ['-cf', 'UTF-8', '-t', 'WINDOWS-1252'])).stdout;

	// Einblicke ins Internet is already UTF-8 and anything that isn't detected as such causes issues
	if (archive.source != 'einblicke') {
		let charset;
		const overrideEntry = overrides[archive.source + '/' + archive.path];
		if (overrideEntry !== undefined && overrideEntry.charset !== null)
			// There is a character encoding override, so just use that
			charset = overrideEntry.charset;
		else {
			// Try to identify the character encoding using uchardet
			charset = decoder.decode((await inputAndExecute(file, 'uchardet')).stdout).trim();

			// For some reason, files identified as MAC-CENTRALEUROPE/IBM865 only convert correctly if interpreted as WINDOWS-1253
			if (charset == 'MAC-CENTRALEUROPE' || charset == 'IBM865')
				charset = 'WINDOWS-1253';
			// Same with IBM852 and WINDOWS-1252
			else if (charset == 'IBM852')
				charset = 'WINDOWS-1252';
			else if (charset == 'unknown') {
				// If the source is The Risc Disc Volume 2, then the file probably uses the RISC OS character set which is based on ISO-8859-1
				// Otherwise, screw it. It's UTF-8
				if (archive.source == 'riscdisc')
					charset = 'ISO-8859-1';
				else
					charset = 'UTF-8';
			}
		}

		// Convert to UTF-8 from the identified character encoding if not already UTF-8
		if (charset != 'ASCII' && charset != 'UTF-8')
			file = (await inputAndExecute(file, 'iconv', ['-cf', charset, '-t', 'UTF-8'])).stdout;
	}

	// Check if the file belongs to PC Press Internet CD and resides on the .yu TLD
	let text = decoder.decode(file);
	if (archive.source == 'pcpress' && archive.url !== null && /https?:\/\/[^\/]+\.yu[\/:]/i.test(archive.url)) {
		// If the text contains <yu> elements, convert again from YUSCII and selectively insert segments into the original conversion
		// TODO: Figure out if content marked as CP852 or CP1250 needs to be converted differently and how
		// TODO: Figure out how to identify <yu>-less YUSCII content without breaking a bunch of other pages in the process
		const yuExp = /(<yu(?: +[a-z0-9]+)?>)(.*?)(<\/yu>|$)/gis;
		const yuMatches = [...text.matchAll(yuExp)];
		if (yuMatches.length > 0) {
			const yuText = decoder.decode(Deno.spawnAndWaitSync('iconv', [filePath, '-cf', 'YU', '-t', 'UTF-8']).stdout);
			const yuMatches2 = [...yuText.matchAll(yuExp)];

			let newText = '';
			let offset = 0;
			for (let i = 0; i < yuMatches.length; i++) {
				const yuMatch = yuMatches[i];
				const yuMatch2 = yuMatches2[i];

				const start = yuMatch.index + yuMatch[1].length;
				const end = yuMatch.index + yuMatch[0].length - yuMatch[3].length;
				if (offset > start)
					continue;

				newText += text.substring(0, start - offset) + yuMatch2[2];
				text = text.substring(end - offset);
				offset = end;
			}

			text = newText + text;
		}
	}

	// Text files in World Wide Catalog Summer 1995 have all locally-available URLs converted into paths, even in non-HTML files
	// So we need to resolve them and convert them back into URLs
	if (archive.source == 'wwcatalog') {
		const blankedHtml = archive.path.endsWith('.HTM') ? blankHtml(text) : text;
		const inlinePathExp = new RegExp(`(?:\\.\\./)+(${archive.path.substring(0, archive.path.indexOf('/')).toLowerCase()}.*?)(?=\\s)`, 'g');
		const inlinePathSlices = [];
		for (let inlinePathMatch; (inlinePathMatch = inlinePathExp.exec(blankedHtml)) !== null;) {
			const inlinePathEntry = pathIndex[archive.source][utils.normalizePath(inlinePathMatch[1])];
			if (inlinePathEntry === undefined)
				continue;

			inlinePathSlices.push({
				start: inlinePathMatch.index,
				end: inlinePathMatch.index + inlinePathMatch[0].length,
				value: inlinePathEntry.url,
			});
		}

		if (inlinePathSlices.length > 0)
			text = utils.replaceSlices(text, inlinePathSlices);
	}

	// Standardize newlines and re-encode text
	text = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
	file = new TextEncoder().encode(text);

	return file;
}

// Identify the file's MIME type
function mimeType(file, typeEntry) {
	const text = new TextDecoder().decode(file);

	// The URL type takes priority over the file path type if it exists
	const { rawType, magicType, pathType, urlType } = typeEntry;
	const extType = urlType ?? pathType;

	// Use the raw type to determine if a file is text-based, unless it is a generic binary type and contradicted by the magic type
	// Then we use the volume of invalid characters in the file, as well as its file extension type, to determine if it is really binary or not
	let isText;
	if (rawType == 'application/octet-stream' && utils.isTextType(magicType)) {
		const invalidTotal = text.length - text.replace(/[\x00\uFFFD]+/g, '').length;
		const invalidRatio = invalidTotal / text.length;
		isText = (magicType == 'text/html' && utils.isTextType(extType)) || invalidRatio < 0.1 && invalidTotal < 1000;
	}
	else
		isText = utils.isTextType(rawType);

	let chosenType = magicType;
	if (isText) {
		// Check if the file appears to be HTML
		if (isHtml(text, magicType, pathType, urlType))
			chosenType = 'text/html';
		// Check if the file appears to be XBM
		else if (text.match(/^static(?:\s+unsigned)?\s+char\s+[^\s]*_bits\[\]\s*=\s*\{/im) !== null)
			chosenType = 'image/x-xbitmap';
		// Check if the file appears to be XPM2
		// TODO: Check for the other XPM versions
		else if (text.match(/^\s*!\s*XPM2/i) !== null)
			chosenType = 'image/x-xpixmap';
		// Use the file extension type if it is text-based but not generic or HTML
		else if (extType != 'text/plain' && utils.isTextType(extType, false, false))
			chosenType = extType;
		// Otherwise, if the magic type is not text-based, use the generic plaintext type
		else if (!utils.isTextType(magicType, false))
			chosenType = 'text/plain';
	}
	else {
		// If the magic type is text-based or generic, use the file extension type if it's not text-based
		if ((magicType == 'application/octet-stream' || utils.isTextType(magicType)) && !utils.isTextType(extType))
			chosenType = extType;
		// Otherwise, use the generic binary type
		else if (utils.isTextType(magicType))
			chosenType = 'application/octet-stream';
	}

	return fixType(chosenType);
}

// Post-process a MIME type
function fixType(type) {
	// Normalize types which are never correct
	if (type == 'application/typescript' || type == 'text/x-devicetree-source' || type == 'text/x-c++src')
		type = 'text/x-csrc';

	// ASP files should always be treated as HTML
	if (type == 'application/x-asp')
		type = 'text/html';

	// mimetype gives WAV files a type that browsers refuse to play, so replace it with a better one
	if (type == 'audio/vnd.wave')
		type = 'audio/wav';

	// Neither file nor mimetype seem to know what a Shockwave file is
	if (type == 'image/x-kodak-dcr')
		type = 'application/x-director';

	return type;
}

// Guess if a piece of text is HTML
function isHtml(text, magicType, pathType, urlType = null) {
	let decision;

	// If the text starts with a shebang, then it's probably not HTML
	if (/^\s*#!/.test(text))
		decision = false;

	// If there are indicators that the file is text-based but not HTML, then we need to be sure that the tags we would otherwise be matching are not part of a script
	let tagMatches = [...text.matchAll(/<\/?([a-z\d]+)(?: [^>\n]*?)?>/gi)];
	if (tagMatches.length > 0 && (magicType != 'text/plain' && utils.isTextType(magicType, false) || utils.isTextType(urlType ?? pathType, false))) {
		// Blank text which is surrounded by quotations or parentheses in case they contain tags
		let blankedText = text, blankedTextOld;
		do {
			blankedTextOld = blankedText;
			blankedText = text.replace(/\([^()\n]+\)|'[^'\n]+'|"[^"\n]+"/g, match => match[0] + match[match.length - 1]);
		}
		while (blankedText != blankedTextOld);

		if (blankedText != text) {
			// Meticulously query remaining tags while being careful of script indicators
			// If less than half of the total potential tags remain, then it's probably not HTML
			const blankedTagMatches = [...blankedText.matchAll(/(?<!(?:\/\/|\/\*|#)[^\n]*|__(?:END|DATA)__.*|= *)<\/?([a-zA-Z\d]+)(?: [^>\n]*?)?>(?! *;)/gms)];
			if (blankedTagMatches.length < tagMatches.length / 2) {
				tagMatches = blankedTagMatches;
				decision = false;
			}
		}
	}

	if (decision === undefined) {
		// If the text has an HTML comment opening sequence, then it's probably HTML
		if (text.includes('<!--'))
			decision = true;

		if (tagMatches.length > 0 && urlType == 'text/html')
			// If there appear to be HTML tags in the text, and the URL has an HTML file extension, then it's probably HTML
			decision = true;
		else if (tagMatches.length == 0)
			// If there is nothing resembling HTML tags in the text, then it's probably HTML only if it has an HTML file extension and no newlines
			decision = urlType == 'text/html' && !text.trim().includes('\n');
	}

	const validTags = [
		'html', 'head', 'title', 'meta', 'body', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
		'p', 'b', 'i', 'u', 'a', 'img', 'pre', 'code', 'hr', 'ul', 'ol', 'li', 'dl',
		'dt', 'dd', 'table', 'tr', 'th', 'td', 'input', 'button', 'select', 'isindex',
		'plaintext', 'frame', 'frameset', 'noframes', 'style', 'applet', 'param',
	];

	// Compare each apparent HTML tag to a list of common tags
	// If one matches, then it's probably HTML
	if (decision === undefined) {
		for (const tagMatch of tagMatches) {
			const tag = tagMatch[1].toLowerCase();
			if (validTags.some(validTag => tag == validTag)) {
				decision = true;
				break;
			}
		}
	}

	// If none of the apparent HTML tags match, then it's probably not HTML
	if (decision === undefined)
		decision = false;

	// If the text appears to be HTML, but the URL and path both lack an HTML file extension, then weigh the amount of valid tags against the whole text content
	// If there is an overwhelmingly larger amount of regular text compared to valid tags, then it's actually probably not HTML
	if (decision === true && pathType != 'text/html' && urlType != 'text/html') {
		const validTagLength = tagMatches.filter(tagMatch => {
			const tag = tagMatch[1].toLowerCase();
			return validTags.some(validTag => tag == validTag);
		}).reduce((sum, tagMatch) => sum + tagMatch[0].length, 0);

		// Threshold subject to change
		if (validTagLength / text.length < 0.02)
			decision = false;
	}

	return decision;
}

// Execute a command with input data and return its output
function inputAndExecute(input, app, args = undefined) {
	const process = new Deno.Command(app, { args: args, stdin: 'piped', stdout: 'piped', stderr: 'piped' }).spawn();
	const writer = process.stdin.getWriter();
	const writePromise = writer.ready
		.then(() => writer.write(input))
		.then(() => writer.close())
		.catch(() => {}); // This is here because mimetype likes to throw errors on random files for some reason (it still works though)
	const readPromise = process.output();
	return Promise.all([writePromise, readPromise]).then(([_, output]) => {
		process.unref();
		return output;
	});
}

// Replace all tags in an HTML document with whitespace
function blankHtml(html, excludeScripts = false) {
	const scriptSlices = [];
	if (excludeScripts) {
		html = html.replace(/(?<=<script(?: [^>]*)?>).*?(?=<\/script>)/gis, (match, index) => {
			scriptSlices.push({
				start: index,
				end: index + match.length,
				value: match,
			});

			return ' '.repeat(match.length);
		});
	}
	else
		html = html.replace(
			/<script(?: [^>]*)?>.*?<\/script>/gis,
			match => ' '.repeat(match.length),
		);

	html = html.replace(
		/<title>.*?<\/title>/gis,
		match => ' '.repeat(match.length),
	).replace(
		/(<[^>]+alt *= *")(.*?)(".*?>)/gis,
		(_, before, keep, after) => ' '.repeat(before.length) + keep + ' '.repeat(after.length),
	).replace(
		/(<[^>]+alt *= *)([^ >]+)(.*?>)/gis,
		(_, before, keep, after) => ' '.repeat(before.length) + keep + ' '.repeat(after.length),
	).replace(
		/<! *-+.*?-+ *>/gs,
		match => ' '.repeat(match.length),
	).replace(
		/<.*?>/gs,
		match => ' '.repeat(match.length),
	).replace(
		/\s+/gs,
		match => ' '.repeat(match.length),
	);

	if (scriptSlices.length > 0)
		html = utils.replaceSlices(html, scriptSlices);

	return html;
}

// Remove any quotes or whitespace surrounding a string
function trimQuotes(str) { return str.trim().replace(/^(["'])?(.*?)\1?$/s, '$2').trim(); }