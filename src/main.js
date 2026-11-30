import * as Comlink from 'comlink';
import { contentType } from '@std/media-types';
import { delay } from '@std/async/delay';
import http from 'node:http';
import net from 'node:net';
import { parseArgs } from '@std/cli/parse-args';
import * as pathUtils from '@std/path';
import { walkSync } from '@std/fs/walk';

import * as utils from './utils.js';

globalThis.scriptContext = 'server';

// Parse command-line arguments
const args = parseArgs(Deno.args, {
	string: ['config'],
	default: { config: 'config.json' },
});

// Load configuration/blocklist/honeypot files
utils.loadConfig(args['config']);
const blocklist = loadBlocklist();
const honeypot = loadHoneypot();

const templates = loadTemplates();
const modes = JSON.parse(Deno.readTextFileSync('data/modes.json'));
const flags = JSON.parse(Deno.readTextFileSync('data/flags.json'));
const highlights = JSON.parse(Deno.readTextFileSync('data/highlights.json'));
const sources = JSON.parse(Deno.readTextFileSync(pathUtils.join(config.buildPath, 'sources.json')));
const stats = JSON.parse(Deno.readTextFileSync(pathUtils.join(config.buildPath, 'stats.json')));
const features = JSON.parse(Deno.readTextFileSync(pathUtils.join(config.buildPath, 'features.json')));

const staticFileInfo = cacheStaticFileInfo();

let httpServer, httpsServer, proxyServer;
let searchDatabase, randomDatabase;
const proxyIdentifier = crypto.randomUUID();

if (features.includes('database')) {
	// Create the database workers
	const searchDatabaseWorker = new Worker(new URL('./db/search.js', import.meta.url), { type: 'module' });
	const randomDatabaseWorker = new Worker(new URL('./db/random.js', import.meta.url), { type: 'module' });
	const databasePath = pathUtils.join(config.buildPath, 'archive95.sqlite');

	// Initiate the workers and begin listening once ready
	Promise.all([
		new Promise(resolve => searchDatabaseWorker.addEventListener('message', () => {
			searchDatabase = Comlink.wrap(searchDatabaseWorker);
			searchDatabase.open(databasePath).then(resolve);
		}, { once: true })),
		new Promise(resolve => randomDatabaseWorker.addEventListener('message', () => {
			randomDatabase = Comlink.wrap(randomDatabaseWorker);
			randomDatabase.open(databasePath, config.randomCacheSize).then(resolve);
		}, { once: true })),
	]).then(() => {
		utils.logMessage('loaded database workers');
		startServer();
	});
}
else
	startServer();

// Begin listening for connections
function startServer() {
	// Start HTTP server
	httpServer = Deno.serve({
		port: config.httpPort,
		onListen: () => serverListen(config.httpPort),
		onError: serverError,
	}, serverHandler);

	// Start HTTPS server
	if (config.httpsPort && config.httpsCert && config.httpsKey)
		httpsServer = Deno.serve({
			port: config.httpsPort,
			cert: Deno.readTextFileSync(config.httpsCert),
			key: Deno.readTextFileSync(config.httpsKey),
			onListen: () => serverListen(config.httpsPort),
			onError: serverError,
		}, serverHandler);

	// Start HTTP proxy server if enabled
	if (config.proxyPort) {
		proxyServer = net.createServer(proxyHandler);
		proxyServer.listen(config.proxyPort);
		proxyServer.on('listening', () => serverListen(config.proxyPort, 'proxy'));
	}
}

// Hand off requests to the HTTP server and transform the response to work with archaic (1994 and earlier) browsers
function proxyHandler(socket) {
	socket.on('data', data => {
		const headerStr = data.toString();
		const requestLine = headerStr.match(/^GET\s+(\/.*?)(?:\s+(HTTP\/[V\d.]+)|\s*)?\r?\n/i);
		if (requestLine !== null) {
			// Extract information from request headers
			const path = requestLine[1].replaceAll(' ', '%20');
			const version = requestLine[2];
			const host = headerStr.match(/^Host:\s*(.*$)/im)?.[1];
			const userAgent = headerStr.match(/^User-Agent:\s*(.*$)/im)?.[1];
			const referer = headerStr.match(/^Referer:\s*(.*$)/im)?.[1];

			// Assemble new headers for the proxy request
			const proxyHeaders = {};
			if (host)
				proxyHeaders['Host'] = host;
			if (userAgent)
				proxyHeaders['User-Agent'] = userAgent;
			if (referer)
				proxyHeaders['Referer'] = referer;
			proxyHeaders['X-Forwarded-For'] = socket.address().address.replace(/^::ffff:/, '');
			proxyHeaders['X-Proxy-Identifier'] = proxyIdentifier;

			// Return 502 Bad Gateway error if the server's response is invalid
			const badGatewayError = () => {
				socket.write('HTTP/1.0 502 Bad Gateway\r\n\r\n');
				socket.end();
			};

			// Perform request to the HTTP server
			http.get({ port: config.httpPort, path: path, headers: proxyHeaders }, response => {
				const chunks = [];
				response.on('data', data => { chunks.push(data); });
				response.on('end', () => {
					// If an HTTP version is defined in the request header, return an HTTP/1.0 formatted response
					// Otherwise, return just the content without any headers as per HTTP/0.9 conventions
					const responseContent = Buffer.concat(chunks);
					if (version) {
						const responseHeaders = Buffer.from([
							'HTTP/1.0 ' + response.statusCode + ' ' + response.statusMessage,
							'Date: ' + response.headers['date'],
							'Content-Type: ' + response.headers['content-type'],
							'Content-Length: ' + responseContent.length,
						].join('\r\n') + '\r\n\r\n');
						socket.write(Buffer.concat([responseHeaders, responseContent]));
					}
					else
						socket.write(responseContent);

					socket.end();
				});
				response.on('error', badGatewayError);
			}).on('error', badGatewayError);
		}
		else {
			// Handle malformed request headers
			socket.write('HTTP/1.0 400 Bad Request\r\n\r\n');
			socket.end();
		}
	});
	// TODO: Maybe log some stuff here?
	socket.on('error', () => {});
}

// Handle incoming requests
async function serverHandler(request, info) {
	const isHttp = request.url.startsWith('http://');
	const isProxied = config.proxyPort && isHttp && request.headers.get('X-Proxy-Identifier') == proxyIdentifier;
	const ipAddress = isProxied ? request.headers.get('X-Forwarded-For') : info.remoteAddr.hostname;
	const userAgent = request.headers.get('User-Agent') ?? '';

	// Check if IP or user agent needs to be blocked
	const blockRequest = config.proxyPort && config.forceProxy && isHttp && !isProxied
		|| blocklist.ipAddresses.some(ipAddressSegment => ipAddress.startsWith(ipAddressSegment))
		|| blocklist.userAgents.some(userAgentSegment => userAgent.includes(userAgentSegment))
		|| config.doHoneypotBlock && honeypot[ipAddress];

	// Log the request if desired
	if (!blockRequest || config.logBlockedRequests)
		utils.logMessage(`${blockRequest ? 'BLOCKED ' : ''}${ipAddress} (${userAgent}): ${request.url}`);

	// Block the request if it needs to be blocked
	if (blockRequest)
		throw new BlockedError();

	// Parse the request URL
	const requestUrl = URL.parse(request.url);
	if (requestUrl === null)
		throw new BadRequestError();

	// If access host is configured, do not allow connections through any other hostname
	// (ancient browsers that do not send the Host header are exempt from this rule)
	if (request.headers.has('Host') && config.accessHosts.length > 0 && !config.accessHosts.some(host => host == requestUrl.hostname))
		throw new BadHostError();

	// Assess the browser's recency so the response can be rendered accordingly
	const modernMode = config.doModernMode && isModernBrowser(userAgent);
	const ancientMode = isAncientBrowser(userAgent);

	// Get body of request URL
	const requestPath = requestUrl.pathname.replace(/^\/+/, '');

	// Initialize response headers
	const headers = new Headers({
		'Content-Type': 'text/html' + (!ancientMode ? ';charset=UTF-8' : ''),
		'Cache-Control': 'max-age=14400',
	});

	// Serve homepage/search results
	if (requestPath == '')
		return new Response(await buildSearch(requestUrl.searchParams, modernMode), { headers: headers });

	// Try serving from static file directory
	const staticFileInfoEntry = staticFileInfo[requestPath];
	if (staticFileInfoEntry !== undefined) {
		headers.set('Content-Type', staticFileInfoEntry.type);
		return new Response(Deno.openSync(staticFileInfoEntry.path).readable, { headers: headers });
	}

	// Extract route info from URL
	const [urlStr, modeId, sourceId, offset, flagIds] = extractRouteInfo(requestUrl, requestPath);
	if (urlStr === undefined)
		throw new NotFoundError(modernMode);

	// If the honeypot is enabled, log the IP if the URL contains a hidden honeypot flag
	// Also block the IP if honeypot blocking is enabled
	if (config.doHoneypot && /\d/.test(flagIds)) {
		if (!honeypot[ipAddress]) {
			honeypot[ipAddress] = true;
			if (config.honeypotFile)
				try { Deno.writeTextFile(config.honeypotFile, ipAddress + '\n', { append: true }); } catch {}
		}
		if (config.doHoneypotBlock)
			throw new BlockedError();
	}

	switch (modeId) {
		case 'view': {
			const [archiveInfoSet, archiveDirs, archiveInfoIndex, isOrphan] = getArchiveInfo(urlStr, sourceId, offset);
			if (archiveInfoSet === undefined)
				throw new UnarchivedError(urlStr, modernMode);
			const archiveInfo = archiveInfoSet[archiveInfoIndex];
			const archiveDir = archiveDirs[archiveInfoIndex];

			const archivePathInfo = getArchivePathInfo(archiveInfo, archiveDir, flagIds);
			const fileType = archiveInfo.types[Math.min(archivePathInfo.typeIndex, archiveInfo.types.length - 1)];
			if (fileType == 'text/html' && (!modernMode || /[ndijk]/.test(flagIds))) {
				const injectLists = JSON.parse(Deno.readTextFileSync(archivePathInfo.injectPath));
				const injectFramesetEntries = injectLists.frames.filter(injectFrameEntry => injectFrameEntry.type == 'frameset');
				const doNavbar = !/[nijk]/.test(flagIds) && (injectFramesetEntries.length == 0 || flagIds.includes('f'));
				const slices = [];

				// Build metadata slices
				const metadata = [];
				if (flagIds.includes('i') || injectLists.metadata.target !== null)
					metadata.push(`<base target="${injectLists.metadata.target ?? '_top'}">`);
				else if (flagIds.includes('j'))
					metadata.push('<script src="/scripts/frames.js"></script>');
				if (/[ijk]/.test(flagIds))
					metadata.push(`<script src="/scripts/redirect.js"></script>`);
				if (modernMode) {
					if (doNavbar)
						metadata.push(
							'<link rel="stylesheet" href="/styles/floating.css">',
							'<link rel="stylesheet" href="/styles/navbar.css">',
						);
					if (!flagIds.includes('p'))
						metadata.push('<link rel="stylesheet" href="/styles/presentation.css">');
				}
				if (metadata.length > 0)
					slices.push({
						start: injectLists.metadata.index,
						end: null,
						value: metadata.join('\n'),
					});

				// Build navbar slice
				if (doNavbar)
					slices.push({
						start: injectLists.navbar.index,
						end: null,
						value: buildNavbar(archiveInfoSet, archiveInfoIndex, flagIds, isOrphan, modernMode),
					});

				// Build frame slices
				if (injectLists.frames.length > 0) {
					// If the 'f' flag is supplied, build a slice to remove <frameset> element and its contents
					if (injectFramesetEntries.length > 0 && flagIds.includes('f')) {
						for (const injectFramesetEntry of injectFramesetEntries)
							slices.push({
								start: injectFramesetEntry.start,
								end: injectFramesetEntry.end,
								value: '',
							});
					}

					// If <frameset> element doesn't exist or the 'f' flag is supplied, remove <noframes> tags to reveal their contents
					if (injectFramesetEntries.length == 0 || flagIds.includes('f')) {
						for (const injectNoframesEntry of injectLists.frames.filter(injectFrameEntry => injectFrameEntry.type == 'noframes'))
							slices.push({
								start: injectNoframesEntry.start,
								end: injectNoframesEntry.end,
								value: '',
							});
					}
				}

				// Build code slices
				slices.push(...getCodeSlices(injectLists.code, flagIds));

				// Build link slices
				slices.push(...getLinkSlices(injectLists.links, archiveInfo, flagIds, requestUrl.origin));

				// Build HTML with replaced slices and serve it
				const html = utils.replaceSlices(Deno.readTextFileSync(archivePathInfo.filePath), slices);
				return new Response(html, { headers: headers });
			}
			else if (fileType == 'text/javascript' && /[ndijk]/.test(flagIds)) {
				let script = Deno.readTextFileSync(archivePathInfo.filePath);

				// Load injection list and build code and link slices
				const injectLists = JSON.parse(Deno.readTextFileSync(archivePathInfo.injectPath));
				const codeSlices = getCodeSlices(injectLists.code, flagIds);
				const linkSlices = getLinkSlices(injectLists.links, archiveInfo, flagIds, requestUrl.origin);

				// Build JavaScript with replaced slices and serve it
				script = utils.replaceSlices(script, codeSlices.concat(linkSlices));
				headers.set('Content-Type', fileType + (!ancientMode ? ';charset=UTF-8' : ''));
				return new Response(script, { headers: headers });
			}
			else if (fileType == 'text/css' && /[ndijk]/.test(flagIds)) {
				let style = Deno.readTextFileSync(archivePathInfo.filePath);

				// Load injection list and build link slices
				const injectLists = JSON.parse(Deno.readTextFileSync(archivePathInfo.injectPath));
				const linkSlices = getLinkSlices(injectLists.links, archiveInfo, flagIds, requestUrl.origin);

				// Build CSS with replaced slices and serve it
				style = utils.replaceSlices(style, linkSlices);
				headers.set('Content-Type', fileType + (!ancientMode ? ';charset=UTF-8' : ''));
				return new Response(style, { headers: headers });
			}
			else if (!/[nijk]/.test(flagIds)) {
				// Embed files using the most appropriate template if the navbar is enabled
				// For iframes with anchors, we take encoded hash characters and carefully convert them into proper anchors
				let archiveUrl = archiveInfo.url;
				if (!archiveInfo.url.includes('%23')) {
					const anchorIndex = urlStr.indexOf('%23');
					if (anchorIndex != -1)
						archiveUrl += '#' + urlStr.substring(anchorIndex + 3);
				}
				const fileFlags = cleanFlags(fileType == 'text/html' ? flagIds + 'i' : (flagIds.includes('p') ? 'np' : 'n'));
				const fileUrl = `/${buildRoute('view', archiveInfo.source, archiveInfo.offset, fileFlags)}/${archiveUrl}`;
				let embed, indent = 'all';
				if (utils.isTextType(fileType, false, false)) {
					embed = buildHtml(templates.compat.embed.text, {
						'TEXT': Deno.readTextFileSync(archivePathInfo.filePath).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
					});
					indent = 'first';
				}
				else {
					if (fileType == 'text/html')
						embed = templates.modern.embed.frame;
					else if (fileType.startsWith('image/'))
						embed = templates.compat.embed.image;
					else if (fileType.startsWith('audio/'))
						embed = templates.compat.embed.audio;
					else if (fileType.startsWith('video/'))
						embed = templates.compat.embed.video;
					else
						embed = 'This file cannot be embedded.';

					embed = buildHtml(embed, {
						'FILE': fileUrl,
						'TYPE': fileType,
					});
				}

				// Build download links to the file being embedded
				const downloadsArr = [];
				if (fileType != 'text/html') {
					if (archiveInfo.types.length > 1 && !flagIds.includes('p')) {
						const originalFileUrl = `/${buildRoute('view', archiveInfo.source, archiveInfo.offset, 'np')}/${archiveUrl}`;
						downloadsArr.push(
							`<a href="${originalFileUrl}">Download (original)</a>`,
							`<a href="${fileUrl}">Download (converted)</a>`,
						);
					}
					else
						downloadsArr.push(`<a href="${fileUrl}">Download</a>`);
				}

				// Build page title
				let title = (isOrphan ? archiveInfo.source + '/' : '') + utils.safeDecode(archiveInfo.url);
				if (fileType == 'text/html' && archivePathInfo.searchPath !== null) {
					const archiveSearchInfo = JSON.parse(Deno.readTextFileSync(archivePathInfo.searchPath));
					if (archiveSearchInfo.title)
						title = archiveSearchInfo.title;
				}

				// We don't need to do any fancy injection here
				const html = buildHtml(templates[modernMode ? 'modern' : 'compat'].embed.main, {
					'TITLE': utils.sanitizeInject(title, false),
					'METADATA': modernMode ? '<link rel="stylesheet" href="/styles/navbar.css">' : '',
					'TYPE': fileType,
					'EMBED': { value: embed, indent: indent },
					'DOWNLOADS': downloadsArr.length > 0 ? '<hr>\n' + downloadsArr.join(' - ') : '',
					'NAVBAR': buildNavbar(archiveInfoSet, archiveInfoIndex, flagIds, isOrphan, modernMode),
				});

				return new Response(html, { headers: headers });
			}
			else {
				// Serve the unprocessed file if the navbar is disabled
				headers.set('Content-Type', fileType + (!ancientMode && utils.isTextType(fileType) ? ';charset=UTF-8' : ''));
				return new Response(Deno.openSync(archivePathInfo.filePath).readable, { headers: headers });
			}
		}
		case 'raw': {
			const [archiveInfoSet, archiveDirs, archiveInfoIndex] = getArchiveInfo(urlStr, sourceId, offset);
			if (archiveInfoSet === undefined)
				throw new NotFoundError(modernMode);
			const archiveInfo = archiveInfoSet[archiveInfoIndex];
			const archiveDir = archiveDirs[archiveInfoIndex];

			const archiveRawPath = pathUtils.join(archiveDir, archiveInfo.files.includes('raw') ? 'raw' : 'file');
			headers.set('Content-Type', archiveInfo.types[0]);
			return new Response(Deno.openSync(archiveRawPath).readable, { headers: headers });
		}
		case 'browse': {
			if (!features.includes('browse'))
				throw new NotFoundError(modernMode);

			// Look for the directory listing file and load it
			const browseInfoSpread = getBrowseInfo(urlStr, sourceId);
			if (browseInfoSpread === null)
				throw new NotFoundError(modernMode);
			const [browseInfo, isOrphan] = browseInfoSpread;

			// Build path header
			const browseRoute = buildRoute('browse', sourceId, null, flagIds);
			const browseNavigationArr = [];
			const sanitizedBrowsePath = [];
			const encodedBrowsePath = [];
			for (let i = 0; i < browseInfo.path.length; i++) {
				sanitizedBrowsePath.push(utils.sanitizeInject(browseInfo.path[i]));
				encodedBrowsePath.push(encodeURI(browseInfo.path[i]));
				if (i < browseInfo.path.length - 1)
					browseNavigationArr.push(`<a href="/${browseRoute}/${encodedBrowsePath.slice(isOrphan ? 1 : 0).join('/')}">${encodedBrowsePath[i]}</a>`);
				else
					browseNavigationArr.push(sanitizedBrowsePath[i]);
			}

			// If we're viewing an orphan directory, temporarily remove the path segment representing the source to prevent issues
			if (isOrphan)
				encodedBrowsePath.shift();

			// Initialize entry list and the character lengths for each column
			const columnLengths = [0, 0, 0, 0, 0, 0];
			const browseEntries = [];
			const addBrowseEntry = browseEntry => {
				browseEntries.push(browseEntry);
				for (let i = 0; i < browseEntry.length - 1; i++) {
					if (browseEntry[i][1].length > columnLengths[i])
						columnLengths[i] = browseEntry[i][1].length;
				}
			};

			// Add column headers and (if applicable) parent directory button to entry list
			addBrowseEntry([['Name', 'Name'], ['From', 'From'], ['To', 'To'], ['Type', 'Type'], ['Size', 'Size'], ['#', '#'], 'blank.gif']);
			if (browseInfo.path.length > 1)
				addBrowseEntry([
					[`<a href="/${browseRoute}/${encodedBrowsePath.slice(0, -1).join('/')}">Parent Directory</a>`, 'Parent Directory'],
					['-', '-'], ['-', '-'], ['-', '-'], ['-', '-'], ['-', '-'],
					'back.gif',
				]);

			// Add directories to entry list
			for (const browseDir of browseInfo.dirs) {
				const browseDirName = (browseDir.name.length > 40 ? browseDir.name.substring(0, 37) + '...' : browseDir.name) + '/';
				const browseDirCount = browseDir.count.toString();
				addBrowseEntry([
					[`<a href="/${browseRoute}/${encodedBrowsePath.concat(encodeURI(browseDir.name)).join('/')}">${utils.sanitizeInject(browseDirName)}</a>`, browseDirName],
					[browseDir.from, browseDir.from],
					[browseDir.to, browseDir.to],
					['-', '-'],
					[browseDir.size, browseDir.size],
					[browseDirCount, browseDirCount],
					'dir.gif',
				]);
			}

			// Add files to entry list
			for (const browseFile of browseInfo.files) {
				const fromLink = `/${buildRoute('view', browseFile.from.source, browseFile.from.offset, flagIds)}/${browseFile.from.url}`;
				const toLink = `/${buildRoute('view', browseFile.to.source, browseFile.to.offset, flagIds)}/${browseFile.to.url}`;
				const isIndex = browseFile.name == '[__ARCHIVE95_INDEX__]';

				// Determine which icon to use based on the file's MIME type
				let icon = 'generic.gif';
				if (utils.isTextType(browseFile.type, true, false))
					icon = 'text.gif';
				else if (browseFile.type.startsWith('image/'))
					icon = 'image.gif';
				else if (browseFile.type.startsWith('audio/'))
					icon = 'sound.gif';
				else if (browseFile.type.startsWith('video/'))
					icon = 'movie.gif';
				else if (browseFile.type.startsWith('application/'))
					icon = 'binary.gif';

				const browseFileName = isIndex ? 'Index File' : (browseFile.name.length > 40 ? browseFile.name.substring(0, 37) + '...' : browseFile.name);
				const browseFileType = browseFile.type.replace(/;.*$/, '');
				const browseFileSize = browseFile.size.toString();
				const browseFileCount = browseFile.count.toString();
				addBrowseEntry([
					[(isIndex ? '<b>' : '') + `<a href="${fromLink}">${utils.sanitizeInject(browseFileName)}</a>` + (isIndex ? '</b>' : ''), browseFileName],
					[`<a href="${fromLink}">${browseFile.from.date}</a>`, browseFile.from.date],
					[`<a href="${toLink}">${browseFile.to.date}</a>`, browseFile.to.date],
					[browseFileType, browseFileType],
					[browseFileSize, browseFileSize],
					[browseFileCount, browseFileCount],
					icon,
				]);
			}

			// Build appropriately-spaced HTML for each entry in the list
			const browseEntryLines = [];
			for (const browseEntry of browseEntries) {
				let line = `<img src="/images/browse/${browseEntry[6]}"> `;
				for (let i = 0; i < browseEntry.length - 1; i++) {
					line += browseEntry[i][0];
					if (i < browseEntry.length - 2) {
						// Circa dates are rendered one character to the left for extra fanciness
						let numSpaces = columnLengths[i] - browseEntry[i][1].length;
						if (browseEntry[i + 1][1].startsWith('~')) {
							browseEntry[i + 1][0] += ' ';
							numSpaces += 3;
						}
						else
							numSpaces += 4;

						line += ' '.repeat(numSpaces);
					}
				}

				browseEntryLines.push(line);
			}

			// Restore path segment representing the source if we're viewing an orphan directory
			if (isOrphan)
				encodedBrowsePath.unshift(sourceId);

			const browseContent = buildHtml(templates.compat.browse.main, {
				'NAVIGATION': browseNavigationArr.join(' / ') + ' /',
				'COLUMNS': browseEntryLines[0],
				'ENTRIES': browseEntryLines.slice(1).join('\n'),
			});
			const browsePage = buildHtml(templates[modernMode ? 'modern' : 'compat'].shell.main, {
				'TITLE': 'Index of ' + sanitizedBrowsePath.join('/'),
				'METADATA': modernMode ? '<link rel="stylesheet" type="text/css" href="/styles/browse.css">' : '',
				'CONTENT': { value: browseContent, indent: 'first' },
			});
			return new Response(browsePage, { headers: headers });
		}
		case 'inlinks': {
			if (!features.includes('inlinks'))
				throw new NotFoundError(modernMode);

			const [inlinksInfo, displayUrl] = getInlinksInfo(urlStr, sourceId);

			let content;
			if (inlinksInfo.length > 0) {
				const links = [];
				for (const inlink of inlinksInfo)
					links.push(buildHtml(templates.compat.inlinks.link, {
						'LINK': `/${buildRoute('view', inlink.source, inlink.offset, flagIds)}/${inlink.url}`,
						'ORIGINAL': utils.sanitizeInject(utils.safeDecode(inlink.url)),
						'SOURCE': inlink.source,
					}));

				content = buildHtml(templates.compat.inlinks.list, { 'LINKS': links.join('\n') });
			}
			else
				content = '<p>There are no links to this URL.</p>';

			const inlinksContent = buildHtml(templates.compat.inlinks.main, {
				'URL': displayUrl,
				'CONTENT': content,
			});
			const inlinksPage = buildHtml(templates[modernMode ? 'modern' : 'compat'].shell.main, {
				'TITLE': 'Inlinks to ' + displayUrl,
				'METADATA': '',
				'CONTENT': inlinksContent,
			});
			return new Response(inlinksPage, { headers: headers });
		}
		case 'options': {
			const [archiveInfoSet, _, archiveInfoIndex] = getArchiveInfo(urlStr, sourceId, offset);
			if (archiveInfoSet === undefined)
				throw new NotFoundError(modernMode);
			const archiveInfo = archiveInfoSet[archiveInfoIndex];
			const archiveUrl = archiveInfo.url;

			// Since query strings are off-limits, links masquerading as checkboxes are used to alter flags
			// The "Apply changes" link simply returns you to the viewer with the flags from the current URL
			const optionsList = [];
			for (const flag of flags) {
				if (flag.hidden || !modernMode && (flag.modern || flag.id == 'p' && !features.includes('presentation')))
					continue;

				const checked = flagIds.includes(flag.id);
				const newFlagIds = checked ? flagIds.replace(flag.id, '') : cleanFlags(flagIds + flag.id);
				optionsList.push(buildHtml(templates.compat.options.option, {
					'OPTIONURL': `/${buildRoute('options', archiveInfo.source, archiveInfo.offset, newFlagIds)}/${archiveUrl}`,
					'FILL': checked != flag.invert ? 'X' : ' ',
					'DESCRIPTION': flag.description,
				}));
			}

			// If enabled, add a bunch of virtually unnoticeable links with flags which will block the IP if toggled, as a measure against bots
			// TODO: Figure out if bots are successfully lured by link elements with no content
			const honeypotLinks = [];
			if (config.doHoneypot) {
				honeypotLinks.push('<!-- DO NOT ACCESS THE LINKS BELOW UNLESS YOU ARE NOT A HUMAN -->');
				for (const flagId of '0123456789') {
					const newFlagIds = flagIds.includes(flagId) ? flagIds.replace(flagId, '') : cleanFlags(flagIds + flagId);
					const honeypotUrl = `/${buildRoute('options', archiveInfo.source, archiveInfo.offset, newFlagIds)}/${archiveUrl}`;
					honeypotLinks.push(`<a href="${honeypotUrl}"><img src="/images/blank.gif" width="1" height="1" align="right" border="0"></a>`);
				}
			}

			const optionsContent = buildHtml(templates.compat.options.main, {
				'OPTIONS': optionsList.join('\n'),
				'ARCHIVEURL': `/${buildRoute('view', archiveInfo.source, archiveInfo.offset, flagIds)}/${archiveUrl}`,
				'HONEYPOT': honeypotLinks.join('\n'),
			});
			const optionsPage = buildHtml(templates[modernMode ? 'modern' : 'compat'].shell.main, {
				'TITLE': 'Options',
				'METADATA': '',
				'CONTENT': optionsContent,
			});
			return new Response(optionsPage, { headers: headers });
		}
		case 'screenshot':
		case 'thumbnail': {
			if (!features.includes('screenshots'))
				throw new NotFoundError(modernMode);

			// Check if the screenshot exists
			const screenshotUrl = urlStr.replaceAll('%23', '#');
			const screenshotRootDir = utils.getArchiveRootDir(utils.normalizeUrl(screenshotUrl), 'screenshots');
			const screenshotInfoSetPath = pathUtils.join(screenshotRootDir, 'screenshots.json');
			if (!utils.getPathInfo(screenshotInfoSetPath)?.isFile)
				throw new NotFoundError(modernMode);

			// Identify the desired screenshot from the set (mostly lifted from getArchiveInfo)
			const screenshotInfoSet = JSON.parse(Deno.readTextFileSync(screenshotInfoSetPath));
			let screenshotInfoIndex = -1;
			if (screenshotInfoSet.length > 1 && sourceId !== undefined) {
				for (let i = 0; i < screenshotInfoSet.length; i++) {
					if (sourceId == screenshotInfoSet[i].source) {
						if (screenshotUrl == screenshotInfoSet[i].url) {
							screenshotInfoIndex = i;
							if (offset === undefined || offset == screenshotInfoSet[i].offset)
								break;
						}
					}
				}
			}
			if (screenshotInfoIndex == -1)
				screenshotInfoIndex = 0;

			// Determine the screenshot's path and serve it
			const screenshotInfo = screenshotInfoSet[screenshotInfoIndex];
			const screenshotDir = pathUtils.join(screenshotRootDir, screenshotInfoIndex.toString().padStart(2, '0') + '_' + screenshotInfo.source);
			const screenshotPath = pathUtils.join(screenshotDir, modeId);
			headers.set('Content-Type', screenshotInfo.type);
			return new Response(Deno.openSync(screenshotPath).readable, { headers: headers });
		}
		case 'random': {
			if (!features.includes('database'))
				throw new NotFoundError(modernMode);

			// Query for a random archive
			const archiveInfo = await randomDatabase.query(!flagIds.includes('m'), !flagIds.includes('o'), sourceId);
			if (archiveInfo === null)
				throw new NotFoundError(modernMode);

			// TODO: Find out if 302 Found responses can be formatted in a way that doesn't cause ancient browsers to hang
			const randomUrl = `/${buildRoute('view', archiveInfo.source, archiveInfo.offset, flagIds)}/${archiveInfo.url}`;
			if (modernMode)
				headers.set('Location', requestUrl.origin + randomUrl);
			headers.set('Cache-Control', 'no-store');
			return new Response(buildHtml(templates.compat.redirect.main, { 'URL': randomUrl }), { status: modernMode ? 302 : 200, headers: headers });
		}
		case 'api': {
			headers.set('Content-Type', 'application/json;charset=UTF-8');

			const subRoute = urlStr.replace(/\/*(?:\?.*)?$/, '');
			const params = requestUrl.searchParams;

			switch (subRoute) {
				case 'search': {
					// Perform a search and return the results
					const [searchResults, _, page] = await performSearch(params);
					const json = {
						total: 0,
						page: page,
						prevPage: page > 1 && searchResults.length > 0,
						nextPage: page < config.maxPage && searchResults.length == config.resultsPerPage + 1,
						results: [],
					};

					if (json.nextPage)
						searchResults.pop();
					json.total = searchResults.length;
					json.results = searchResults;

					return new Response(JSON.stringify(json), { headers: headers });
				}
				case 'archives': {
					// Return information on all archives belonging to the given URL
					const urlParam = params.get('url');
					if (urlParam) {
						const sourceParam = sources[params.get('source')] !== undefined ? params.get('source') : undefined;
						const [archiveInfoSet] = getArchiveInfo(urlParam, sourceParam);
						if (archiveInfoSet !== undefined)
							return new Response(JSON.stringify(archiveInfoSet), { headers: headers });
					}

					return new Response('[]', { headers: headers });
				}
				case 'get': {
					// Return detailed information on the given archive
					const urlParam = params.get('url');
					if (urlParam) {
						const sourceParam = sources[params.get('source')] !== undefined ? params.get('source') : undefined;
						const offsetParam = parseInt(params.get('offset'), 10) || undefined;
						const [archiveInfoSet, archiveDirs, archiveInfoIndex] = getArchiveInfo(urlParam, sourceParam, offsetParam);
						if (archiveInfoSet !== undefined) {
							const archiveInfo = archiveInfoSet[archiveInfoIndex];
							const archiveDir = archiveDirs[archiveInfoIndex];
							const archivePathInfo = getArchivePathInfo(archiveInfo, archiveDir, params.get('p') == 'true' ? 'p' : '');
							archiveInfo.inject = archivePathInfo.injectPath !== null
								? JSON.parse(Deno.readTextFileSync(archivePathInfo.injectPath))
								: {};
							archiveInfo.search = archivePathInfo.searchPath !== null
								? JSON.parse(Deno.readTextFileSync(archivePathInfo.searchPath))
								: {};

							return new Response(JSON.stringify(archiveInfo), { headers: headers });
						}
					}

					return new Response('{}', { headers: headers });
				}
				case 'browse': {
					if (!features.includes('browse'))
						break;

					// Return the contents of the given directory
					const browseInfoSpread = getBrowseInfo(params.get('url') || '', params.get('source') || undefined);
					if (browseInfoSpread !== null) {
						const [browseInfo] = browseInfoSpread;
						return new Response(JSON.stringify(browseInfo), { headers: headers });
					}

					return new Response('{}', { headers: headers });
				}
				case 'inlinks': {
					if (!features.includes('inlinks'))
						break;

					// Return all archived pages which link to the given URL
					const [inlinksInfo] = getInlinksInfo(params.get('url') || '', params.get('source') || undefined);
					return new Response(JSON.stringify(inlinksInfo), { headers: headers });
				}
			}

			throw new NotFoundError(modernMode);
		}
		case 'about': {
			const aboutPage = buildHtml(templates[modernMode ? 'modern' : 'compat'].shell.main, {
				'TITLE': 'About Archive95',
				'METADATA': '',
				'CONTENT': templates.compat.about.main,
			});
			return new Response(aboutPage, { headers: headers });
		}
		case 'sources': {
			const splitSourceRoute = urlStr.replace(/\/*(?:\?.*)?$/, '').split(/(?<=^[^/]+)\/+/);
			const sourceId = splitSourceRoute[0] || null;
			const sourceRoute = splitSourceRoute[1]?.replace(/\/{2,}/g, '/') || null;
			if (sourceId != null) {
				const source = sources[sourceId];
				if (source === undefined)
					throw new NotFoundError(modernMode);

				if (sourceRoute == 'list') {
					// Return a complete entry listing for a specific source
					const listPage = buildHtml(templates[modernMode ? 'modern' : 'compat'].shell.main, {
						'TITLE': 'Entry Listing of ' + source.title,
						'METADATA': '',
						'CONTENT': Deno.readTextFileSync(pathUtils.join(config.buildPath, 'lists', sourceId + '.html')),
					});
					return new Response(listPage, { headers: headers });
				}
				else if (sourceRoute !== null)
					throw new NotFoundError(modernMode);

				const grandTotal = stats.totals.urls + stats.totals.orphans + stats.totals.errorPages + stats.totals.brokenPages;
				const grandTotalNoErrors = stats.totals.urls + stats.totals.orphans + stats.totals.brokenPages;
				const grandTotalNoBroken = stats.totals.urls + stats.totals.orphans;
				const totalLinks = stats.totals.archivedLinks + stats.totals.unarchivedLinks + stats.totals.deadendLinks;
				const totalLinksNoDeadends = stats.totals.archivedLinks + stats.totals.unarchivedLinks;
				const totalEmbeds = stats.totals.archivedEmbeds + stats.totals.unarchivedEmbeds + stats.totals.deadendEmbeds;
				const totalEmbedsNoDeadends = stats.totals.archivedEmbeds + stats.totals.unarchivedEmbeds;

				const sourceGrandTotal = stats.sources[sourceId].urls + stats.sources[sourceId].orphans + stats.sources[sourceId].errorPages + stats.sources[sourceId].brokenPages;
				const sourceGrandTotalNoErrors = stats.sources[sourceId].urls + stats.sources[sourceId].orphans + stats.sources[sourceId].brokenPages;
				const sourceGrandTotalNoBroken = stats.sources[sourceId].urls + stats.sources[sourceId].orphans;
				const sourceTotalLinks = stats.sources[sourceId].archivedLinks + stats.sources[sourceId].unarchivedLinks + stats.sources[sourceId].deadendLinks;
				const sourceTotalLinksNoDeadends = stats.sources[sourceId].archivedLinks + stats.sources[sourceId].unarchivedLinks;
				const sourceTotalEmbeds = stats.sources[sourceId].archivedEmbeds + stats.sources[sourceId].unarchivedEmbeds + stats.sources[sourceId].deadendEmbeds;
				const sourceTotalEmbedsNoDeadends = stats.sources[sourceId].archivedEmbeds + stats.sources[sourceId].unarchivedEmbeds;

				// Build HTML for source entry totals
				let sourceEntryTotals = buildHtml(templates.compat.stats.entries, {
					'URLTOTAL': stats.sources[sourceId].urls.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].urls, stats.totals.urls, 'all URLs'),
					'ORPHANTOTAL': stats.sources[sourceId].orphans.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].orphans, stats.totals.orphans, 'all orphans'),
					'TEXTTOTAL': stats.sources[sourceId].textFiles.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].textFiles, stats.totals.textFiles, 'all text files'),
					'MEDIATOTAL': stats.sources[sourceId].mediaFiles.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].mediaFiles, stats.totals.mediaFiles, 'all media files'),
					'OTHERTOTAL': stats.sources[sourceId].otherFiles.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].otherFiles, stats.totals.otherFiles, 'all other files'),
					'ERRORTOTAL': stats.sources[sourceId].errorPages.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].errorPages, stats.totals.errorPages, 'all error pages'),
					'BROKENTOTAL': stats.sources[sourceId].brokenPages.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].brokenPages, stats.totals.brokenPages, 'all broken pages'),
					'GRANDTOTAL': sourceGrandTotal.toLocaleString('en-US') + getPercentString(sourceGrandTotal, grandTotal, 'all files'),
					'GRANDTOTALNOERRORS': sourceGrandTotalNoErrors.toLocaleString('en-US') + getPercentString(sourceGrandTotalNoErrors, grandTotalNoErrors, 'all files'),
					'GRANDTOTALNOBROKEN': sourceGrandTotalNoBroken.toLocaleString('en-US') + getPercentString(sourceGrandTotalNoBroken, grandTotalNoBroken, 'all files'),
				});
				if (features.includes('screenshots'))
					sourceEntryTotals += `\n\n         <b>Screenshots:</b> ${stats.sources[sourceId].screenshots.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].screenshots, stats.totals.screenshots)}`;

				// Build HTML for source link totals
				const sourceLinkTotals = buildHtml(templates.compat.stats.links, {
					'ARCHIVEDLINKTOTAL': stats.sources[sourceId].archivedLinks.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].archivedLinks, sourceTotalLinks, 'source links'),
					'ARCHIVEDEMBEDTOTAL': stats.sources[sourceId].archivedEmbeds.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].archivedEmbeds, sourceTotalEmbeds, 'source embeds'),
					'UNARCHIVEDLINKTOTAL': stats.sources[sourceId].unarchivedLinks.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].unarchivedLinks, sourceTotalLinks, 'source links'),
					'UNARCHIVEDEMBEDTOTAL': stats.sources[sourceId].unarchivedEmbeds.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].unarchivedEmbeds, sourceTotalEmbeds, 'source embeds'),
					'DEADENDLINKTOTAL': stats.sources[sourceId].deadendLinks.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].deadendLinks, sourceTotalLinks, 'source links'),
					'DEADENDEMBEDTOTAL': stats.sources[sourceId].deadendEmbeds.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].deadendEmbeds, sourceTotalEmbeds, 'source embeds'),
					'LINKTOTAL': sourceTotalLinks.toLocaleString('en-US') + getPercentString(sourceTotalLinks, totalLinks, 'all links'),
					'LINKTOTALNODEADENDS': sourceTotalLinksNoDeadends.toLocaleString('en-US') + getPercentString(sourceTotalLinksNoDeadends, totalLinksNoDeadends, 'all links'),
					'EMBEDTOTAL': sourceTotalEmbeds.toLocaleString('en-US') + getPercentString(sourceTotalEmbeds, totalEmbeds, 'all embeds'),
					'EMBEDTOTALNODEADENDS': sourceTotalEmbedsNoDeadends.toLocaleString('en-US') + getPercentString(sourceTotalEmbedsNoDeadends, totalEmbedsNoDeadends, 'all embeds'),
					'UNLINKEDURLTOTAL': stats.sources[sourceId].unlinkedUrls.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].unlinkedUrls, stats.sources[sourceId].urls, 'source URLs'),
					'UNLINKEDORPHANTOTAL': stats.sources[sourceId].unlinkedOrphans.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].unlinkedOrphans, stats.sources[sourceId].orphans, 'source orphans'),
					'UNLINKEDTEXTTOTAL': stats.sources[sourceId].unlinkedTextFiles.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].unlinkedTextFiles, stats.sources[sourceId].textFiles, 'source text files'),
					'UNLINKEDMEDIATOTAL': stats.sources[sourceId].unlinkedMediaFiles.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].unlinkedMediaFiles, stats.sources[sourceId].mediaFiles, 'source media files'),
					'UNLINKEDOTHERTOTAL': stats.sources[sourceId].unlinkedOtherFiles.toLocaleString('en-US') + getPercentString(stats.sources[sourceId].unlinkedOtherFiles, stats.sources[sourceId].otherFiles, 'source other files'),
				});

				// Return detailed information about a specific source
				const sourceContent = buildHtml(templates.compat.sources.source, {
					'ID': sourceId,
					'TITLE': source.title,
					'AUTHOR': source.author,
					'ARCHIVEDATE': stats.sources[sourceId].from != stats.sources[sourceId].to ? stats.sources[sourceId].from + ' to ' + stats.sources[sourceId].to : source.archiveDate,
					'PUBLISHDATE': source.publishDate,
					'TYPE': source.type,
					'GENERATORS': source.generators.join(', '),
					'LANGUAGES': source.languages.join(', '),
					'LINKS': source.links.map(link => `<dd><a href="${link}" target="_blank">${utils.sanitizeInject(utils.safeDecode(link))}</a></dd>`).join('\n'),
					'DESCRIPTION': source.description,
					'INTEGRITY': source.integrity.map(bullet => '<li>' + bullet + '</li>').join('\n'),
					'REMEDIATIONS': source.remediations.map(bullet => '<li>' + bullet + '</li>').join('\n'),
					'ENTRYTOTALS': sourceEntryTotals,
					'LINKTOTALS': sourceLinkTotals,
				});
				const sourcePage = buildHtml(templates[modernMode ? 'modern' : 'compat'].shell.main, {
					'TITLE': source.title,
					'METADATA': '',
					'CONTENT': { value: sourceContent, indent: 'none' },
				});
				return new Response(sourcePage, { headers: headers });
			}

			// Sort source IDs by the first letter of their titles
			const sortedSources = {};
			let letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
			const nonLetters = [];
			for (const sourceId in sources) {
				const letter = sources[sourceId].title[0].toUpperCase();
				if (sortedSources[letter] === undefined)
					sortedSources[letter] = [];
				sortedSources[letter].push(sourceId);

				if (!letters.includes(letter))
					nonLetters.push(letter);
			}
			letters += nonLetters.toSorted().join('');

			// Build alphabetically-sorted index of data sources as well as shortcut links to each letter
			const lettersHtmlArr = [];
			const sourcesHtmlArr = [];
			for (const letter of letters) {
				if (sortedSources[letter] !== undefined) {
					sortedSources[letter].sort((a, b) => sources[a].title.localeCompare(sources[b].title, 'en', { sensitivity: 'base' }));
					lettersHtmlArr.push(`<b><a href="#${letter}">${letter}</a></b>`);
					sourcesHtmlArr.push(`<h2><a name="${letter}">${letter}</a></h2>`);
					for (const sourceId of sortedSources[letter]) {
						const source = sources[sourceId];
						const date = stats.sources[sourceId].from != stats.sources[sourceId].to ? stats.sources[sourceId].from + ' to ' + stats.sources[sourceId].to : source.archiveDate;
						sourcesHtmlArr.push(`<p><a href="/sources/${sourceId}">${source.title}</a> by ${source.author}, ${date}</p>`);
					}
				}
				else
					lettersHtmlArr.push(letter);
			}

			// Return list of data sources
			const sourcesContent = buildHtml(templates.compat.sources.main, {
				'LETTERS': lettersHtmlArr.join(' | '),
				'SOURCES': sourcesHtmlArr.join('\n'),
			});
			const sourcesPage = buildHtml(templates[modernMode ? 'modern' : 'compat'].shell.main, {
				'TITLE': 'Data Sources',
				'METADATA': '',
				'CONTENT': sourcesContent,
			});
			return new Response(sourcesPage, { headers: headers });
		}
		case 'stats': {
			const grandTotal = stats.totals.urls + stats.totals.orphans + stats.totals.errorPages + stats.totals.brokenPages;
			const grandTotalNoErrors = stats.totals.urls + stats.totals.orphans + stats.totals.brokenPages;
			const grandTotalNoBroken = stats.totals.urls + stats.totals.orphans;
			const totalLinks = stats.totals.archivedLinks + stats.totals.unarchivedLinks + stats.totals.deadendLinks;
			const totalLinksNoDeadends = stats.totals.archivedLinks + stats.totals.unarchivedLinks;
			const totalEmbeds = stats.totals.archivedEmbeds + stats.totals.unarchivedEmbeds + stats.totals.deadendEmbeds;
			const totalEmbedsNoDeadends = stats.totals.archivedEmbeds + stats.totals.unarchivedEmbeds;

			// Build HTML for entry totals
			let entryTotals = buildHtml(templates.compat.stats.entries, {
				'URLTOTAL': stats.totals.urls.toLocaleString('en-US'),
				'ORPHANTOTAL': stats.totals.orphans.toLocaleString('en-US'),
				'TEXTTOTAL': stats.totals.textFiles.toLocaleString('en-US'),
				'MEDIATOTAL': stats.totals.mediaFiles.toLocaleString('en-US'),
				'OTHERTOTAL': stats.totals.otherFiles.toLocaleString('en-US'),
				'ERRORTOTAL': stats.totals.errorPages.toLocaleString('en-US'),
				'BROKENTOTAL': stats.totals.brokenPages.toLocaleString('en-US'),
				'GRANDTOTAL': grandTotal.toLocaleString('en-US'),
				'GRANDTOTALNOERRORS': grandTotalNoErrors.toLocaleString('en-US'),
				'GRANDTOTALNOBROKEN': grandTotalNoBroken.toLocaleString('en-US'),
			});
			if (features.includes('screenshots'))
				entryTotals += `\n\n         <b>Screenshots:</b> ${stats.totals.screenshots.toLocaleString('en-US')}`;

			// Build HTML for link totals
			const linkTotals = buildHtml(templates.compat.stats.links, {
				'ARCHIVEDLINKTOTAL': stats.totals.archivedLinks.toLocaleString('en-US') + getPercentString(stats.totals.archivedLinks, totalLinks, 'all links'),
				'ARCHIVEDEMBEDTOTAL': stats.totals.archivedEmbeds.toLocaleString('en-US') + getPercentString(stats.totals.archivedEmbeds, totalEmbeds, 'all embeds'),
				'UNARCHIVEDLINKTOTAL': stats.totals.unarchivedLinks.toLocaleString('en-US') + getPercentString(stats.totals.unarchivedLinks, totalLinks, 'all links'),
				'UNARCHIVEDEMBEDTOTAL': stats.totals.unarchivedEmbeds.toLocaleString('en-US') + getPercentString(stats.totals.unarchivedEmbeds, totalEmbeds, 'all embeds'),
				'DEADENDLINKTOTAL': stats.totals.deadendLinks.toLocaleString('en-US') + getPercentString(stats.totals.deadendLinks, totalLinks, 'all links'),
				'DEADENDEMBEDTOTAL': stats.totals.deadendEmbeds.toLocaleString('en-US') + getPercentString(stats.totals.deadendEmbeds, totalEmbeds, 'all embeds'),
				'LINKTOTAL': totalLinks.toLocaleString('en-US'),
				'LINKTOTALNODEADENDS': totalLinksNoDeadends.toLocaleString('en-US'),
				'EMBEDTOTAL': totalEmbeds.toLocaleString('en-US'),
				'EMBEDTOTALNODEADENDS': totalEmbedsNoDeadends.toLocaleString('en-US'),
				'UNLINKEDURLTOTAL': stats.totals.unlinkedUrls.toLocaleString('en-US') + getPercentString(stats.totals.unlinkedUrls, stats.totals.urls, 'all URLs'),
				'UNLINKEDORPHANTOTAL': stats.totals.unlinkedOrphans.toLocaleString('en-US') + getPercentString(stats.totals.unlinkedOrphans, stats.totals.orphans, 'all orphans'),
				'UNLINKEDTEXTTOTAL': stats.totals.unlinkedTextFiles.toLocaleString('en-US') + getPercentString(stats.totals.unlinkedTextFiles, stats.totals.textFiles, 'all text files'),
				'UNLINKEDMEDIATOTAL': stats.totals.unlinkedMediaFiles.toLocaleString('en-US') + getPercentString(stats.totals.unlinkedMediaFiles, stats.totals.mediaFiles, 'all media files'),
				'UNLINKEDOTHERTOTAL': stats.totals.unlinkedOtherFiles.toLocaleString('en-US') + getPercentString(stats.totals.unlinkedOtherFiles, stats.totals.otherFiles, 'all other files'),
			});

			const buildRanking = (rankingProp, header, nameTransformer = null) => {
				const ranking = stats.rankings[rankingProp];

				// Get maximum lengths of each column
				const maxRankLength = ranking.length.toString().length + 1;
				const maxNameLength = Math.max(...ranking.map(rankingEntry => rankingEntry.name.length), header.length);
				const maxCountLength = Math.max(...ranking.map(rankingEntry => rankingEntry.count.toLocaleString('en-US').length), 1);

				// Build ranking rows
				const rankRows = [
					' ' + [' '.repeat(maxRankLength), header.padEnd(maxNameLength, ' '), '#'].join('   '),
					'-' + ['-'.repeat(maxRankLength), '-'.repeat(maxNameLength), '-'.repeat(maxCountLength)].join('- -') + '-',
				];
				for (let i = 0; i < ranking.length; i++) {
					const rankColumns = [
						((i + 1) + '.').padStart(maxRankLength, ' '),
						(nameTransformer !== null ? nameTransformer(ranking[i].name) : ranking[i].name) + ' '.repeat(maxNameLength - ranking[i].name.length),
						ranking[i].count.toLocaleString('en-US'),
					];
					rankRows.push(' ' + rankColumns.join('   '));
				}

				return rankRows.join('\n');
			};

			const buildGraph = graphProp => {
				const years = Object.keys(stats.graphs[graphProp]).map(year => parseInt(year, 10)).toSorted();
				const minYear = years[0];
				const maxYear = years[years.length - 1];

				const maxMonthlyEntryCount = Math.max(...Object.values(stats.graphs[graphProp]).map(months => Math.max(...Object.values(months).map(month => month.approx + month.circa))));
				const powersOfTen = Math.ceil(Math.log10(maxMonthlyEntryCount));
				const powerSteps = 5;
				const graphHeight = powersOfTen * powerSteps;

				// Build graph columns
				const monthColumns = [];
				for (let year = minYear; year <= maxYear; year++) {
					const yearObj = stats.graphs[graphProp][year.toString()];
					for (let month = 1; month <= 12; month++) {
						const monthObj = yearObj?.[month.toString().padStart(2, '0')];
						if (monthObj !== undefined) {
							const lesserProp = monthObj.approx < monthObj.circa ? 'approx' : 'circa';
							const greaterProp = monthObj.approx < monthObj.circa ? 'circa' : 'approx';
							const lesserLength = monthObj[lesserProp] > 0 ? Math.max(1, Math.round(Math.log10(monthObj[lesserProp]) * powerSteps)) : 0;
							const greaterLength = Math.max(1, Math.round(Math.log10(monthObj[greaterProp]) * powerSteps)) - lesserLength;

							const emptyStr = ' '.repeat(graphHeight - (lesserLength + greaterLength));
							const greaterStr = (greaterProp == 'approx' ? '#' : ':').repeat(greaterLength);
							const lesserStr = (lesserProp == 'circa' ? ':' : '#').repeat(lesserLength);

							monthColumns.push(emptyStr + greaterStr + lesserStr);
						}
						else
							monthColumns.push(' '.repeat(graphHeight));
					}
				}

				// Build ASCII graph
				let graph = '';
				let currentPower = powersOfTen;
				const labelLength = Math.pow(10, powersOfTen).toString().length;
				for (let y = 0; y < graphHeight; y++) {
					let graphRow = '';

					if (y % powerSteps == 0) {
						graphRow += Math.pow(10, currentPower).toString().padStart(labelLength, ' ');
						currentPower--;
					}
					else
						graphRow += ' '.repeat(labelLength);

					graphRow += ' |';

					for (let x = 0; x < monthColumns.length; x++) {
						if (y < graphHeight - 1 || monthColumns[x][y] != ' ')
							graphRow += monthColumns[x][y];
						else
							graphRow += '_';
					}

					graph += graphRow.trimEnd() + '\n';
				}

				// Add year labels to graph
				graph += ' '.repeat(labelLength + 2);
				for (let year = minYear; year <= maxYear; year++)
					graph += '\\___' + year + '___/';

				// Add key to graph
				const circaKey = ': - non-approximate archival date';
				const approxKey = '# - approximate archival date';
				const keyOffset = ' '.repeat(Math.max(labelLength + 2, labelLength + (maxYear - minYear + 1) * 12 - circaKey.length));
				graph += '\n\n' + keyOffset + approxKey + '\n' + keyOffset + circaKey;

				return graph;
			};

			const statsContent = buildHtml(templates.compat.stats.main, {
				'ENTRYTOTALS': entryTotals,
				'LINKTOTALS': linkTotals,
				'DOMAINENTRYRANKING': buildRanking('domainEntryCounts', 'Domain', features.includes('browse') ? domain => `<a href="/browse/${domain}">${domain}</a>` : null),
				'URLARCHIVERANKING': buildRanking('urlArchiveCounts', 'URL', url => `<a href="/view/${url}">${url}</a>`),
				'INLINKRANKINGS': features.includes('inlinks') ? buildHtml(templates.compat.stats.inlinks, {
					'ARCHIVEDURLINLINKRANKING': buildRanking('archivedUrlInlinkCounts', 'URL',  url => `<a href="/inlinks/${url}">${url}</a>`),
					'UNARCHIVEDURLINLINKRANKING': buildRanking('unarchivedUrlInlinkCounts', 'URL',  url => `<a href="/inlinks/${url}">${url}</a>`),
				}) : '',
				'MIMETYPEENTRYRANKING': buildRanking('mimeTypeEntryCounts', 'MIME Type'),
				'TYPESOURCERANKING': buildRanking('typeSourceCounts', 'Type'),
				'GENERATORSOURCERANKING': buildRanking('generatorSourceCounts', 'Generator'),
				'LANGUAGESOURCERANKING': buildRanking('languageSourceCounts', 'Language'),
				'ALLGRAPH': buildGraph('all'),
				'TEXTGRAPH': buildGraph('text'),
				'MEDIAGRAPH': buildGraph('media'),
				'OTHERGRAPH': buildGraph('other'),
			});
			const statsPage = buildHtml(templates[modernMode ? 'modern' : 'compat'].shell.main, {
				'TITLE': 'Statistics',
				'METADATA': '',
				'CONTENT': { value: statsContent, indent: 'none' },
			});
			return new Response(statsPage, { headers: headers });
		}
		case 'deadend': {
			throw new DeadEndError(modernMode);
		}
	}
}

// Log when the server begins listening on a port
function serverListen(port, label = null) {
	utils.logMessage(`listening on http${port == config.httpsPort ? 's' : ''}://localhost:${port}/${label !== null ? ` (${label})` : ''}`);
}

// Build the error page
function serverError(error) {
	const status = error.status || 500;
	const statusText = error.statusText || 'Internal Server Error';
	const message = error.name == 'ArchiveError' ? error.message : 'The server had trouble processing your request.';

	let links = '';
	if (error.options instanceof Array) {
		if (features.includes('database'))
			error.options.push('<li><a href="/random">Go to a random page</a></li>');
		links = buildHtml(templates.compat.error.links, { 'OPTIONS': error.options.join('\n') });
	}

	const errorContent = buildHtml(templates.compat.error.main, {
		'STATUSTEXT': statusText,
		'MESSAGE': message,
		'LINKS': links,
	});
	const errorPage = buildHtml(templates[error.modernMode ? 'modern' : 'compat'].shell.main, {
		'TITLE': statusText,
		'METADATA': '<base target="_top">',
		'CONTENT': errorContent,
	});

	// The server did not purposefully invoke this error, so dump the stack
	if (error.name != 'ArchiveError')
		utils.logMessage(error.stack);

	return new Response(errorPage, { status: status, headers: { 'Content-Type': 'text/html' } });
}

// Try to shut down the server and database workers gracefully when a SIGINT or SIGTERM signal is received
let shuttingDown = false;
async function serverShutdown() {
	if (shuttingDown)
		return;
	shuttingDown = true;

	utils.logMessage('shutting down...');
	const serverPromises = [];
	const databasePromises = [];
	if (httpServer)
		serverPromises.push(httpServer.shutdown());
	if (httpsServer)
		serverPromises.push(httpsServer.shutdown());
	if (proxyServer)
		serverPromises.push(new Promise(resolve => proxyServer.close(resolve)));
	if (features.includes('database'))
		databasePromises.push(searchDatabase.close(), randomDatabase.close());

	// Try to shut everything down gracefully within the set timeout, otherwise kill the process
	await Promise.race([
		Promise.all(serverPromises).then(() => Promise.all(databasePromises)),
		delay(config.shutdownTimeout).then(() => utils.logMessage('shutdown is taking too long, exiting forcefully...')),
	]);

	Deno.exit();
}
Deno.addSignalListener('SIGINT', serverShutdown);
Deno.addSignalListener('SIGTERM', serverShutdown);

// Search the database based on a set of query string parameters and return the results
async function performSearch(params) {
	// Build search filters
	const searchFilters = {
		fieldTitle: !params.has('field') || params.has('field', 'title'),
		fieldContent: !params.has('field') || params.has('field', 'content'),
		fieldUrl: !params.has('field') || params.has('field', 'url'),
		formatText: !params.has('format') || params.has('format', 'text'),
		formatMedia: !params.has('format') || params.has('format', 'media'),
		formatOther: !params.has('format') || params.has('format', 'other'),
		includeOrphans: params.size == 0 || params.has('include', 'orphans'),
		includeErrors: params.has('include', 'errors'),
		includeBroken: params.has('include', 'broken'),
		source: sources[params.get('source')] !== undefined ? params.get('source') : null,
	};

	// If no search query was supplied, just return the built search filters
	if (!params.has('query'))
		return [[], searchFilters];

	// Parse the requested page and clamp it
	const page = Math.min(config.maxPage, Math.max(1, parseInt(params.get('page'), 10) || 1));

	// "Search fields" filter
	const fieldConditions = [];
	if (searchFilters.fieldTitle && searchFilters.fieldContent && searchFilters.fieldUrl)
		fieldConditions.push('search MATCH ?1');
	else {
		if (searchFilters.fieldTitle)
			fieldConditions.push('title MATCH ?1');
		if (searchFilters.fieldContent)
			fieldConditions.push('content MATCH ?1');
		if (searchFilters.fieldUrl)
			fieldConditions.push('decodedUrl MATCH ?1');
	}
	let whereString = `(${fieldConditions.join(' OR ')})`;

	// "Search formats" filter
	const formatConditions = [];
	if (!searchFilters.formatText || !searchFilters.formatMedia || !searchFilters.formatOther) {
		if (searchFilters.formatText)
			formatConditions.push("format = 'text'");
		if (searchFilters.formatMedia)
			formatConditions.push("format = 'media'");
		if (searchFilters.formatOther)
			formatConditions.push("format = 'other'");

		whereString += ` AND (${formatConditions.join(' OR ')})`;
	}

	// "Search includes" filter
	const includeConditions = [];
	if (!searchFilters.includeOrphans)
		includeConditions.push('orphan = 0');
	if (!searchFilters.includeErrors)
		includeConditions.push('error = 0');
	if (!searchFilters.includeBroken)
		includeConditions.push('broken = 0');
	if (includeConditions.length > 0)
		whereString += ` AND ${includeConditions.join(' AND ')}`;

	// "Search source" filter
	if (searchFilters.source !== null)
		whereString += ` AND source = '${searchFilters.source}'`;

	// Check if the search query matches any URLs when normalized, and add them to the top of the search results
	const query = params.get('query').replaceAll('#', '%23');
	const searchResults = [];
	let searchOffset = 0;
	if (searchFilters.fieldUrl && !/[ "]/.test(query)) {
		const [archiveInfoSet, archiveDirs, _, isOrphan] = getArchiveInfo(query, searchFilters.source || undefined);
		if (archiveInfoSet !== undefined) {
			for (let i = 0; i < archiveInfoSet.length; i++) {
				const archiveInfo = archiveInfoSet[i];
				const archiveDir = archiveDirs[i];

				// Apply search filters
				const archiveFormat = utils.getTypeFormat(archiveInfo.types[archiveInfo.types.length - 1]);
				if ((!searchFilters.formatText && archiveFormat == 'text')
				|| (!searchFilters.formatMedia && archiveFormat == 'media')
				|| (!searchFilters.formatOther && archiveFormat == 'other')
				|| (!searchFilters.includeOrphans && isOrphan)
				|| (!searchFilters.includeErrors && archiveInfo.error)
				|| (!searchFilters.includeBroken && archiveInfo.broken)
				|| (searchFilters.source !== null && archiveInfo.source != searchFilters.source))
					continue;

				// Update offset but only add to result array if we're on the first page
				searchOffset++;
				if (page > 1)
					continue;

				// Initialize result entry
				const searchResult = {
					source: archiveInfo.source,
					url: archiveInfo.url,
					offset: archiveInfo.offset,
					orphan: isOrphan ? 1 : 0,
					displayUrl: '<b>' + archiveInfo.url + '</b>',
					title: null,
					content: null,
				};

				// Load in title/content text if applicable, trimming the latter to the first 24 words
				const archivePathInfo = getArchivePathInfo(archiveInfo, archiveDir);
				if (archivePathInfo.searchPath !== null) {
					const archiveSearchInfo = JSON.parse(Deno.readTextFileSync(archivePathInfo.searchPath));
					searchResult.title = archiveSearchInfo.title;
					searchResult.content = archiveSearchInfo.content?.match(/^(?:[^\s]+(?:\s+|$)){0,24}/)[0].trimEnd() || null;
					if (searchResult.content !== null && searchResult.content.length < archiveSearchInfo.content.length)
						searchResult.content += '...';
				}

				// Push to result array and prevent the database query from returning duplicates
				searchResults.push(searchResult);
				whereString += ` AND NOT (source == '${archiveInfo.source}' AND url == '${archiveInfo.url}')`;
			}
		}
	}

	if (features.includes('database')) {
		// Parse the search query
		const parsedQuery = query.replace(/"[^"]+"|[^ "]+|"/g, (match, offset, str) => {
			// FTS5 is used for database searches, and it's very easy to make invalid queries
			// An easy fix would be to surround every word in quotation marks, but that would prevent most advanced features from being used
			// So instead we will selectively and meticulously escape the most problematic characters
			if (match == '"')
				// Escape loose quotation marks that aren't surrounding a segment
				return '""';
			else if (match.startsWith('"') && match.endsWith('"'))
				// If the segment is already surrounded by quotation marks, we don't need to do anything
				return match;
			else if (/^(?:https?|ftp):\/\/[^ ]+$/i.test(match))
				// If the segment appears to be a URL, normalize it and surround in quotation marks to maximize potential results
				// This fails to match some URLs and is made mostly redundant by the below code, but meh. When it works it works
				return '"' + utils.normalizeUrl(match) + '"';
			else
				// Loose words need most non-alphanumeric characters to be escaped
				return match.replace(/[^\w"+:*^]+/g, (subMatch, subOffset) => {
					const realOffset = offset + subOffset;
					const leftPlus = realOffset > 0 && /[\w"]/.test(str[realOffset - 1]) ? '+' : '';
					const rightPlus = realOffset + subMatch.length < str.length && /[\w"]/.test(str[realOffset + subMatch.length]) ? '+' : '';
					return leftPlus + '"' + subMatch.split('').join('"+"') + '"' + rightPlus;
				});
		});

		// Attempt to perform the search
		// If there's an error, we just pretend there were no results
		try {
			const limit = config.resultsPerPage + 1 - (page == 1 ? searchOffset : 0);
			const offset = (page - 1) * config.resultsPerPage - (page > 1 ? searchOffset : 0);
			searchResults.push(...await searchDatabase.query(`
				SELECT source, url, offset, orphan,
					highlight(search, 3, '<b>', '</b>') displayUrl,
					highlight(search, 4, '<b>', '</b>') title,
					snippet(search, 5, '<b>', '</b>', '...', 24) content
				FROM search WHERE ${whereString}
				ORDER BY rank LIMIT ?2 OFFSET ?3
			`, parsedQuery, limit, offset));
		}
		catch {}
	}

	return [searchResults, searchFilters, page];
}

// Locate the archive in the filesystem and gather useful data
function getArchiveInfo(url, sourceId = undefined, offset = undefined) {
	let archiveInfoSet, archiveDirs, archiveInfoIndex, isOrphan = false;
	let archiveRootDir, archiveInfoSetPath, archiveFound = false;

	// Check the urls directory first
	const normalizedUrls = [utils.normalizeUrl(url)];
	if (/#|%23/.test(url))
		normalizedUrls.push(utils.normalizeUrl(utils.splitAnchor(url, true)[0]));
	if (url.includes('?'))
		normalizedUrls.push(normalizedUrls[0].replace(/\?.*$/, ''));
	for (const normalizedUrl of normalizedUrls) {
		archiveRootDir = utils.getArchiveRootDir(normalizedUrl, 'urls');
		archiveInfoSetPath = pathUtils.join(archiveRootDir, 'archives.json');
		archiveFound = utils.getPathInfo(archiveInfoSetPath)?.isFile;
		if (archiveFound)
			break;
	}

	if (archiveFound) {
		// The archive exists in the urls directory, now identify where it resides in the set
		archiveInfoSet = JSON.parse(Deno.readTextFileSync(archiveInfoSetPath));
		archiveInfoIndex = -1;
		if (archiveInfoSet.length > 1 && sourceId !== undefined) {
			for (let i = 0; i < archiveInfoSet.length; i++) {
				// First make sure if the source matches
				if (sourceId == archiveInfoSet[i].source) {
					// If an exact URL (and if defined, offset) match was found, use this archive and stop searching
					if (url == archiveInfoSet[i].url) {
						archiveInfoIndex = i;
						if (offset === undefined || offset == archiveInfoSet[i].offset)
							break;
					}
					// Otherwise, if the archive isn't an error/broken page, use it but keep searching for an exact URL match
					if (!archiveInfoSet[i].error && !archiveInfoSet[i].broken)
						archiveInfoIndex = i;
				}
			}
		}
		// No match was found, so just use the earliest archive
		if (archiveInfoIndex == -1)
			archiveInfoIndex = 0;

		// Get each archive's directory
		archiveDirs = [];
		for (let i = 0; i < archiveInfoSet.length; i++)
			archiveDirs.push(pathUtils.join(archiveRootDir, i.toString().padStart(2, '0') + '_' + archiveInfoSet[i].source));
	}
	else if (sourceId !== undefined) {
		// If a source was provided, check the orphans directory if nothing was found in the urls directory
		const normalizedPaths = [utils.normalizePath(url)];
		if (/#|%23/.test(url))
			normalizedPaths.push(utils.normalizePath(utils.splitAnchor(url, true)[0]));
		if (url.includes('?'))
			normalizedPaths.push(normalizedPaths[0].replace(/\?.*$/, ''));
		for (const normalizedPath of normalizedPaths) {
			archiveRootDir = utils.getArchiveRootDir(pathUtils.join(sourceId, normalizedPath), 'orphans');
			archiveInfoSetPath = pathUtils.join(archiveRootDir, 'archive.json');
			archiveFound = utils.getPathInfo(archiveInfoSetPath)?.isFile;
			if (archiveFound)
				break;
		}

		if (archiveFound) {
			const archiveInfo = JSON.parse(Deno.readTextFileSync(archiveInfoSetPath));
			archiveInfoSet = [archiveInfo];
			archiveInfoIndex = 0;
			archiveDirs = [archiveRootDir];
			isOrphan = true;
		}
	}

	return archiveFound
		? [archiveInfoSet, archiveDirs, archiveInfoIndex, isOrphan]
		: [undefined, undefined, undefined, undefined];
}

// Resolve the paths of certain archive JSON files if they exist
function getArchivePathInfo(archiveInfo, archiveDir, flagIds = '') {
	const archivePathInfo = {
		filePath: null,
		injectPath: null,
		searchPath: null,
		typeIndex: 0,
	};

	if (!flagIds.includes('p')) {
		if (archiveInfo.files.includes('file_p')) {
			archivePathInfo.filePath = pathUtils.join(archiveDir, 'file_p');
			archivePathInfo.typeIndex = 1;
		}
		if (archiveInfo.files.includes('inject_p.json'))
			archivePathInfo.injectPath = pathUtils.join(archiveDir, 'inject_p.json');
	}

	if (archivePathInfo.filePath === null)
		archivePathInfo.filePath = pathUtils.join(archiveDir, 'file');
	if (archivePathInfo.injectPath === null && archiveInfo.files.includes('inject.json'))
		archivePathInfo.injectPath = pathUtils.join(archiveDir, 'inject.json');
	if (archiveInfo.files.includes('search.json'))
		archivePathInfo.searchPath = pathUtils.join(archiveDir, 'search.json');

	return archivePathInfo;
}

// Gather directory listing information for a URL
function getBrowseInfo(url, sourceId = undefined) {
	// Look for the directory listing file and load it
	const browseFileName = sourceId !== undefined ? `browse_${sourceId}.json` : 'browse.json';
	let browseFilePath = pathUtils.join(utils.getArchiveRootDir(utils.normalizeUrl(url), 'urls'), browseFileName);
	let isOrphan = false;
	if (!utils.getPathInfo(browseFilePath)?.isFile) {
		if (sourceId === undefined)
			return null;
		else {
			browseFilePath = pathUtils.join(utils.getArchiveRootDir(pathUtils.join(sourceId, utils.normalizePath(url)), 'orphans'), browseFileName);
			if (!utils.getPathInfo(browseFilePath)?.isFile)
				return null;
			isOrphan = true;
		}
	}

	const browseInfo = JSON.parse(Deno.readTextFileSync(browseFilePath));
	return [browseInfo, isOrphan];
}

// Gather inlinks information for a URL
function getInlinksInfo(url, sourceId = undefined) {
	let inlinksInfo = [];
	let displayUrl = utils.normalizeUrl(url);

	// Look for the inlinks listing file and load it
	let inlinksDir = utils.getArchiveRootDir(displayUrl, 'urls');
	let inlinksPath = pathUtils.join(inlinksDir, 'inlinks.json');
	if (utils.getPathInfo(inlinksPath)?.isFile)
		inlinksInfo = JSON.parse(Deno.readTextFileSync(inlinksPath));
	else if (sourceId !== undefined) {
		const normalizedPath = utils.normalizePath(url);
		inlinksDir = utils.getArchiveRootDir(pathUtils.join(sourceId, normalizedPath), 'orphans');
		inlinksPath = pathUtils.join(inlinksDir, 'inlinks.json');
		if (utils.getPathInfo(inlinksPath)?.isFile) {
			inlinksInfo = JSON.parse(Deno.readTextFileSync(inlinksPath));
			displayUrl = normalizedPath;
		}
	}

	displayUrl = utils.sanitizeInject(displayUrl);
	return [inlinksInfo, displayUrl];
}

// Create a list of replaceable slices from a link injection list
function getLinkSlices(linkInjectList, archiveInfo, flagIds, origin) {
	// Determine the most appropriate way to hide the navbar
	let noNavbarFlagId = 'n';
	if (/[ij]/.test(flagIds))
		noNavbarFlagId = 'j';
	else if (/[dk]/.test(flagIds))
		noNavbarFlagId = 'k';

	// Build slices for each link on the page
	const defaultFlagIds = flagIds.replace('i', '');
	const iframeFlagIds = cleanFlags(defaultFlagIds + 'i');
	const noNavbarFlagIds = cleanFlags(defaultFlagIds + noNavbarFlagId);
	const slices = [];
	for (const injectLinkEntry of linkInjectList) {
		// Determine which set of flag IDs to use for the current link
		let injectFlagIds = defaultFlagIds;
		if (flagIds.includes('i') && injectLinkEntry.isRefresh)
			injectFlagIds = iframeFlagIds;
		else if (!injectLinkEntry.isRefresh && injectLinkEntry.isAsset)
			injectFlagIds = noNavbarFlagIds;

		// For iframes, if the link exists in the archive and includes an anchor, encode the hash character so the anchor can be seen by the server
		let injectUrl = injectLinkEntry.url;
		if (/[ij]/.test(flagIds) && injectLinkEntry.source !== null && !injectUrl.includes('%23') && injectUrl.indexOf('#') > 0)
			injectUrl = injectUrl.replaceAll('#', '%23');

		let sliceValue = injectUrl;
		if (flagIds.includes('e')) {
			// If the 'e' flag is supplied, don't process the link except to remove unnecessary anchors and prepend orphan paths with slashes
			if (!/^[a-z]+:/i.test(sliceValue))
				sliceValue = '/' + sliceValue;
			sliceValue = sliceValue.replace(/%23.*?(?=$|#)/, '');
		}
		else if (injectLinkEntry.source !== null)
			// If the link is accompanied by a source, point it within the archive
			sliceValue = `/${buildRoute('view', injectLinkEntry.source, injectLinkEntry.offset, injectFlagIds)}/${injectUrl}`;
		else if (/^https?:/i.test(injectUrl)) {
			if (injectLinkEntry.isAsset || flagIds.includes('w'))
				// Do the same as above if the 'w' flag is supplied or if the link itself specifies it
				// It's fine if the link goes nowhere - it's better than potentially loading off-site resources
				sliceValue = `/${buildRoute('view', archiveInfo.source, null, injectFlagIds)}/${injectUrl}`;
			else
				// Otherwise, point the link to the Wayback Machine
				sliceValue = buildWaybackLink(injectUrl, archiveInfo);
		}
		else if (!/^[a-z]+:/i.test(injectUrl))
			// If the link has no source and is not a full URL, point it within the archive even though it's guaranteed not to be a valid link
			sliceValue = `/${buildRoute('view', archiveInfo.source, null, injectFlagIds)}/${injectUrl.replace(/^\/+/, '')}`;

		// Make the slice value a fully-formed URL if specified
		if (injectLinkEntry.doOrigin)
			sliceValue = origin + sliceValue;

		slices.push({
			start: injectLinkEntry.start,
			end: injectLinkEntry.end,
			value: sliceValue,
		});
	}

	return slices;
}

// Create a list of replaceable slices from a code injection list
function getCodeSlices(codeInjectList, flagIds) {
	const slices = [];
	const [iFlag, jFlag, sFlag, cFlag] = [flagIds.includes('i'), flagIds.includes('j'), flagIds.includes('s'), flagIds.includes('c')];
	for (const injectCodeEntry of codeInjectList) {
		let value;
		if (injectCodeEntry.type == 'forceself' && iFlag)
			// Inject a target attribute into link elements to force them to only update the iframe's window context
			value = ' target="_self"';
		else if (injectCodeEntry.type == 'selfref' && iFlag && !jFlag)
			// Prevent self-targeted links from updating the iframe's window context and creating two navigation bars
			value = '_top';
		else if (injectCodeEntry.type == 'jstopdef' && (iFlag || jFlag))
			// Define a JavaScript variable pointing to the iframe's window context
			value = 'window.ARCHIVE95_TOP = self; while (ARCHIVE95_TOP.parent != top) ARCHIVE95_TOP = ARCHIVE95_TOP.parent; ';
		else if (injectCodeEntry.type == 'jstopref' && (iFlag || jFlag) || injectCodeEntry.type == 'jsparentref' && iFlag && !jFlag)
			// Replace JavaScript references to the top window context with the variable pointing to the iframe's window context
			value = 'ARCHIVE95_TOP';
		else if (injectCodeEntry.type == 'jselem' && sFlag)
			// Blank script tags and their contents
			value = '';
		else if (injectCodeEntry.type == 'jsattr' && sFlag)
			// Make JavaScript links and event attributes do nothing
			value = 'void(0)';
		else if (injectCodeEntry.type == 'css' && cFlag)
			// Blank CSS content
			value = '';

		if (value !== undefined)
			slices.push({
				start: injectCodeEntry.start,
				end: injectCodeEntry.end,
				value: value,
			});
	}

	return slices;
}

// Build home/search pages based on query strings
async function buildSearch(params, modernMode) {
	const [searchResults, searchFilters, page] = await performSearch(params);
	params.delete('page');

	// Initialize template definitions
	const shellDefs = {
		'TITLE': 'Archive95',
		'METADATA': modernMode ? '<link rel="stylesheet" type="text/css" href="/styles/search.css">' : '',
	};
	const searchDefs = {
		'QUERY': '',
		'TOTAL': (stats.totals.urls + stats.totals.orphans).toLocaleString('en-US'),
		'FOCUS': '',
		'OPTIONS': { value: '', indent: modernMode ? 'all' : 'first' },
		'HEADER': 'Welcome to Archive95',
	};

	// Build search options
	if (features.includes('database'))
		searchDefs['OPTIONS'].value = buildHtml(templates[modernMode ? 'modern' : 'compat'].search.options, {
			'FIELDTITLE': searchFilters.fieldTitle ? ' checked' : '',
			'FIELDCONTENT': searchFilters.fieldContent ? ' checked' : '',
			'FIELDURL': searchFilters.fieldUrl ? ' checked' : '',
			'FORMATTEXT': searchFilters.formatText ? ' checked' : '',
			'FORMATMEDIA': searchFilters.formatMedia ? ' checked' : '',
			'FORMATOTHER': searchFilters.formatOther ? ' checked' : '',
			'INCLUDEORPHANS': searchFilters.includeOrphans ? ' checked' : '',
			'INCLUDEERRORS': searchFilters.includeErrors ? ' checked' : '',
			'INCLUDEBROKEN': searchFilters.includeBroken ? ' checked' : '',
			'SOURCES': Object.keys(sources).map(sourceId => `<option value="${sourceId}"${sourceId == searchFilters.source ? ' selected' : ''}>${sourceId}</option>`).join(modernMode ? '\n' : ''),
		});

	// Render the homepage if no search query was supplied
	if (!params.has('query')) {
		const highlightsHtmlArr = [];
		for (const category in highlights) {
			highlightsHtmlArr.push(`<dt><b>${category}:</b></dt>`);

			const categoryHtmlArr = [];
			const entries = highlights[category];
			for (const name in entries) {
				const entry = entries[name];
				categoryHtmlArr.push(`${entry.break ? '<br>' : ''}<a href="/${buildRoute('view', entry.source, entry.offset, null)}/${entry.url}">${name}</a>`);
			}

			highlightsHtmlArr.push(`<dd>${categoryHtmlArr.join(' - ')}</dd>`);
		}

		// For modern mode, build just the highlights because they are displayed separately from the welcome text (which is static)
		// For compatibility mode, build the full homepage content
		if (modernMode) {

			searchDefs['FOCUS'] = ' autofocus';
			searchDefs['CONTENT'] = templates.modern.search.home;
			searchDefs['HIGHLIGHTS'] = buildHtml(templates.modern.search.highlights, { 'HIGHLIGHTS': highlightsHtmlArr.join('\n') });
		}
		else
			searchDefs['CONTENT'] = buildHtml(templates.compat.search.home, {
				'TOTALENTRIES': (stats.totals.urls + stats.totals.orphans).toLocaleString('en-US'),
				'TOTALSOURCES': Object.keys(sources).length.toLocaleString('en-US'),
				'HIGHLIGHTS': highlightsHtmlArr.join('\n'),
				'RANDOM': features.includes('database') ? templates.compat.search.random : '',
			});
	}
	else {
		const sanitizedQuery = utils.sanitizeInject(params.get('query'));

		const resultSegments = [];
		if (searchResults.length > 0) {
			if (!modernMode)
				resultSegments.push('<hr>');

			// Build HTML for each result
			const resultTemplate = modernMode ? templates.modern.search.result : templates.compat.search.result;
			for (const result of searchResults.slice(0, config.resultsPerPage)) {
				const displayUrl = utils.safeDecode(result.displayUrl);
				resultSegments.push(buildHtml(resultTemplate, {
					'LINK': `/${buildRoute('view', result.source, result.offset, null)}/${result.url}`,
					'TITLE': result.title ?? displayUrl,
					'URL': displayUrl,
					'SOURCE': result.source + (result.orphan ? ' (orphan file)' : ''),
					'TEXT': result.content ?? '',
				}));

				if (!modernMode)
					resultSegments.push('<hr>');
			}

			const doPrevPage = page > 1 && searchResults.length > 0;
			const doNextPage = page < config.maxPage && searchResults.length == config.resultsPerPage + 1;
			const prevText = '&lt;&lt; Prev';
			const nextText = 'Next &gt;&gt;';
			const prevButton = doPrevPage ? `<a href="?${params.toString()}&page=${page - 1}">${prevText}</a>` : prevText;
			const nextButton = doNextPage ? `<a href="?${params.toString()}&page=${page + 1}">${nextText}</a>` : nextText;
			const multiplePages = doPrevPage || doNextPage;
			const displayTotal = multiplePages ? config.resultsPerPage + '+' : searchResults.length.toString();

			// Build navigation HTML
			let navigate;
			if (modernMode)
				navigate = buildHtml(templates.modern.search.navigate, {
					'TOTAL': displayTotal,
					'S': searchResults.length != 1 ? 's' : '',
					'QUERY': sanitizedQuery,
					'PREV': multiplePages ? prevButton : '',
					'NEXT': multiplePages ? nextButton : '',
				});
			else
				navigate = prevButton + ' ' + nextButton;

			// Insert navigation HTML before the search results (and if the page is displaying the maximum results, after)
			if (modernMode || multiplePages) {
				resultSegments.unshift(navigate);
				if (multiplePages && searchResults.length >= config.resultsPerPage)
					resultSegments.push(navigate);
			}

			// Insert result total header before navigation HTML in compatibility mode
			if (!modernMode)
				resultSegments.unshift(`<h2>${displayTotal} result${searchResults.length != 1 ? 's' : ''} for ${sanitizedQuery}</h2>`);
		}
		else {
			let noResults = 'No results were found for the given query.';
			if (!modernMode)
				noResults = '<p>' + noResults + '</p>';

			resultSegments.push(noResults);
		}

		shellDefs['TITLE'] = `Search results for ${sanitizedQuery}`;
		searchDefs['QUERY'] = sanitizedQuery;
		searchDefs['HEADER'] = 'Search results';
		searchDefs['CONTENT'] = resultSegments.join('\n');
		searchDefs['HIGHLIGHTS'] = '';
	}

	shellDefs['CONTENT'] = buildHtml(templates[modernMode ? 'modern' : 'compat'].search.main, searchDefs);
	return buildHtml(templates[modernMode ? 'modern' : 'compat'].shell.main, shellDefs);
}

// Build navigation bar
function buildNavbar(archiveInfoSet, archiveInfoIndex, flagIds, isOrphan, modernMode) {
	const archiveInfo = archiveInfoSet[archiveInfoIndex];
	const displayUrl = utils.sanitizeInject(utils.safeDecode(archiveInfo.url));

	const messages = [];
	if (isOrphan)
		messages.push('(orphan file)');
	if (archiveInfo.warn)
		messages.push('(possibly inaccurate URL)');
	if (archiveInfo.error)
		messages.push('(error page)');
	if (archiveInfo.broken)
		messages.push('(broken page)');
	if (archiveInfo.types[0] != 'text/html')
		messages.push('(embed)');

	const urlSegments = utils.splitUrl(archiveInfo.url, isOrphan ? archiveInfo.source : null);
	if (urlSegments.length > 1 && (archiveInfo.types[0] != 'text/html' || urlSegments[urlSegments.length - 1].includes('?') || urlSegments[urlSegments.length - 1].includes('.')))
		urlSegments.pop();
	if (isOrphan)
		urlSegments.shift();

	let navbar = '';
	if (modernMode) {
		const navbarDefs = {
			'URL': displayUrl,
			'MESSAGE': messages.map(message => `<div class="archive95-navbar-message">${message}</div>`).join('\n'),
			'SOURCEINFO': `/sources/${archiveInfo.source}`,
			'WAYBACK': !isOrphan ? `<a href="${buildWaybackLink(archiveInfo.url, archiveInfo)}" target="_blank">Wayback</a>` : '',
			'LIVE': !isOrphan ? `<a href="${archiveInfo.url}" target="_blank">Live</a>` : '',
			'RAW': `/${buildRoute('raw', archiveInfo.source, archiveInfo.offset, null)}/${archiveInfo.url}`,
			'BROWSE': features.includes('browse') ? `<a href="/${buildRoute('browse', isOrphan ? archiveInfo.source : null, null, flagIds)}/${encodeURI(urlSegments.join('/'))}">Browse</a>` : '',
			'INLINKS': features.includes('inlinks') ? `<a href="/${buildRoute('inlinks', archiveInfo.source, null, flagIds)}/${archiveInfo.url}">Inlinks</a>` : '',
			'OPTIONS': `/${buildRoute('options', archiveInfo.source, archiveInfo.offset, flagIds)}/${archiveInfo.url}`,
			'RANDOM': features.includes('database') ? buildHtml(templates.modern.navbar.random, { 'URL': `/${buildRoute('random', null, null, flagIds)}` }) : '',
		};

		const archiveButtons = [];
		for (let i = 0; i < archiveInfoSet.length; i++) {
			if (i != archiveInfoIndex && (archiveInfoSet[i].error && !flagIds.includes('r') || archiveInfoSet[i].broken && !flagIds.includes('b')))
				continue;

			archiveButtons.push(buildHtml(templates.modern.navbar.archive, {
				'ACTIVE': i == archiveInfoIndex ? ' class="archive95-navbar-active"' : '',
				'URL': `/${buildRoute('view', archiveInfoSet[i].source, archiveInfoSet[i].offset, flagIds)}/${archiveInfoSet[i].url}`,
				'ICON': `/images/sources/${archiveInfoSet[i].source}.gif`,
				'SOURCE': sources[archiveInfoSet[i].source].title,
				'DATE': archiveInfoSet[i].date,
			}));
		}
		navbarDefs['ARCHIVES'] = archiveButtons.join('\n');

		const screenshots = [];
		if (features.includes('screenshots') && !isOrphan) {
			const screenshotRootDir = utils.getArchiveRootDir(utils.normalizeUrl(archiveInfo.url), 'screenshots');
			const screenshotInfoSetPath = pathUtils.join(screenshotRootDir, 'screenshots.json');
			if (utils.getPathInfo(screenshotInfoSetPath)?.isFile) {
				const screenshotInfoSet = JSON.parse(Deno.readTextFileSync(screenshotInfoSetPath));
				for (const screenshotInfo of screenshotInfoSet) {
					const screenshotUrl = screenshotInfo.url.replaceAll('#', '%23');
					const screenshotSource = sources[screenshotInfo.source];
					screenshots.push(buildHtml(templates.modern.navbar.screenshot, {
						'IMAGE': `/${buildRoute('screenshot', screenshotInfo.source, screenshotInfo.offset, null)}/${screenshotUrl}`,
						'THUMB': `/${buildRoute('thumbnail', screenshotInfo.source, screenshotInfo.offset, null)}/${screenshotUrl}`,
						'SOURCE': screenshotSource.title,
						'DATE': screenshotSource.archiveDate,
					}));
				}
			}
		}
		navbarDefs['SCREENSHOTS'] = screenshots.join('\n');

		navbar = buildHtml(templates.modern.navbar.main, navbarDefs);
	}
	else {
		const navbarDefs = {
			'RANDOM': features.includes('database') ? buildHtml(templates.compat.navbar.random, { 'URL': `/${buildRoute('random', null, null, flagIds)}` }) : '',
			'OPTIONS': `/${buildRoute('options', archiveInfo.source, archiveInfo.offset, flagIds)}/${archiveInfo.url}`,
			'INLINKS': features.includes('inlinks') ? buildHtml(templates.compat.navbar.inlinks, { 'URL': `/${buildRoute('inlinks', archiveInfo.source, null, flagIds)}/${archiveInfo.url}` }) : '',
			'BROWSE': features.includes('browse') ? buildHtml(templates.compat.navbar.browse, { 'URL': `/${buildRoute('browse', isOrphan ? archiveInfo.source : null, null, flagIds)}/${encodeURI(urlSegments.join('/'))}` }) : '',
			'RAW': `/${buildRoute('raw', archiveInfo.source, archiveInfo.offset, null)}/${archiveInfo.url}`,
			'LIVE': !isOrphan ? buildHtml(templates.compat.navbar.live, { 'URL': archiveInfo.url }) : '',
			'WAYBACK': !isOrphan ? buildHtml(templates.compat.navbar.wayback, { 'URL': buildWaybackLink(archiveInfo.url, archiveInfo) }) : '',
			'SOURCEINFO': `/sources/${archiveInfo.source}`,
			'URL': displayUrl,
			'SOURCE': sources[archiveInfo.source].title,
			'DATE': archiveInfo.date,
			'MESSAGE': messages.join(' '),
		};

		const archiveButtons = [];
		for (let i = 0; i < archiveInfoSet.length; i++) {
			if (i != archiveInfoIndex && (archiveInfoSet[i].error && !flagIds.includes('r') || archiveInfoSet[i].broken && !flagIds.includes('b')))
				continue;

			let archiveButton = `<a href="/${buildRoute('view', archiveInfoSet[i].source, archiveInfoSet[i].offset, flagIds)}/${archiveInfoSet[i].url}">${archiveInfoSet[i].source}</a>`;
			if (i == archiveInfoIndex)
				archiveButton = '<b>' + archiveButton + '</b>';
			archiveButtons.push(archiveButton);
		}
		navbarDefs['ARCHIVES'] = archiveButtons.join(', ');

		const screenshots = [];
		if (features.includes('screenshots') && !isOrphan) {
			const screenshotRootDir = utils.getArchiveRootDir(utils.normalizeUrl(archiveInfo.url), 'screenshots');
			const screenshotInfoSetPath = pathUtils.join(screenshotRootDir, 'screenshots.json');
			if (utils.getPathInfo(screenshotInfoSetPath)?.isFile) {
				const screenshotInfoSet = JSON.parse(Deno.readTextFileSync(screenshotInfoSetPath));
				for (const screenshotInfo of screenshotInfoSet) {
					const screenshotUrl = screenshotInfo.url.replaceAll('#', '%23');
					const screenshotSource = sources[screenshotInfo.source];
					screenshots.push(buildHtml(templates.compat.navbar.screenshot, {
						'IMAGE': `/${buildRoute('screenshot', screenshotInfo.source, screenshotInfo.offset, null)}/${screenshotUrl}`,
						'SOURCE': screenshotSource.title,
						'DATE': screenshotSource.archiveDate,
					}));
				}
			}
		}
		navbarDefs['SCREENSHOTS'] = screenshots.join('\n');

		navbar = buildHtml(templates.compat.navbar.main, navbarDefs);
	}

	return navbar;
}

// Generate a link to the Wayback Machine
function buildWaybackLink(url, archiveInfo) {
	const timestamp = archiveInfo.date.replace(/[^\d]/g, '').substring(0, 14);
	return `http://web.archive.org/web/${timestamp}/${url}`;
}

// Safely fill HTML template with text definitions
function buildHtml(template, defs) {
	// Parse and check validity of each definition (this is the one time I wish I was using TypeScript)
	const parsedDefs = {};
	for (const field in defs) {
		const def = {};
		if (defs[field] !== null && typeof(defs[field]) == 'object') {
			def.value = defs[field].value;
			def.indent = defs[field].indent;
		}
		else {
			def.value = defs[field];
			def.indent = 'all';
		}
		def.value = (def.value ?? '').toString();
		def.indent = def.indent && ['all', 'first', 'none', 'collapse'].some(option => def.indent == option) ? def.indent : 'all';
		parsedDefs[field] = def;
	}

	const varSlices = [];
	const varExp = /(\n)?(\t+)?\{(.*?)\}/gs;
	for (let match; (match = varExp.exec(template)) !== null;) {
		const newLine = match[1] ?? '';
		const tabs = match[2] ?? '';
		const def = parsedDefs[match[3]] ?? '';

		let value;
		if (def.value == '' || def.indent == 'collapse')
			// Delete all newlines and indents preceding the variable
			value = def.value;
		else if (def.indent == 'none')
			// Delete all indents preceding the variable
			value = newLine + def.value;
		else if (def.indent == 'first')
			// Preserve indents preceding the variable but don't add indents after any newlines
			value = newLine + tabs + def.value;
		else if (def.indent == 'all')
			// Preserve indents preceding the variable and add indents after any newlines
			value = newLine + def.value.replace(/^/gm, tabs);

		varSlices.push({
			start: match.index,
			end: match.index + match[0].length,
			value: value,
		});
	}

	return utils.replaceSlices(template, varSlices);
}

// Check if the user agent suggests a somewhat recent (ie. >2019) browser
function isModernBrowser(userAgent) {
	const fieldMatch = userAgent.match(/(Chrome|Firefox|Safari)\/([\d.]+)/);
	if (fieldMatch !== null) {
		const browser = fieldMatch[1];
		const version = parseInt(fieldMatch[2], 10);
		return (browser == 'Chrome'  && version >= 80)
			|| (browser == 'Firefox' && version >= 72)
			|| (browser == 'Safari'  && version >= 604);
	}

	return false;
}

// Check if the user agent suggests an extremely old (ie. <1995) browser
function isAncientBrowser(userAgent) {
	const mozillaMatch = userAgent.match(/Mozilla\/([\d.]+)/);
	if (mozillaMatch !== null) {
		// Netscape 1.1 is the oldest version not to complain if the Content-Type header defines a charset
		// So if the version is older than that, then the browser is considered to be ancient
		const version = parseFloat(mozillaMatch[1]);
		return isNaN(version) || version < 1.1;
	}

	// Any browser not pretending to be Mozilla is definitely prehistoric
	return true;
}

// Split and parse route information from a URL
function extractRouteInfo(requestUrl, requestPath) {
	if (!requestUrl)
		return [undefined, undefined, undefined, undefined, undefined];

	// Separate route and URL components, and clean up slashes
	let routeStr, urlStr;
	const pathSeparator = requestPath.indexOf('/');
	if (pathSeparator > 0) {
		routeStr = requestPath.substring(0, pathSeparator);
		urlStr = requestPath.substring(pathSeparator + 1).replace(/^\/+/, '');
		if (requestUrl.search == '' && requestUrl.href.endsWith('?'))
			urlStr += '?';
		else
			urlStr += requestUrl.search;
	}
	else {
		routeStr = requestPath.replace(/\/+$/, '');
		urlStr = '';
	}

	// Parse the route
	const routeMatch = routeStr.match(/^([a-z0-9]+)(?:-([a-z0-9]+)(\+\d+)?)?(?:_([a-z0-9]+))?$/);
	if (routeMatch === null)
		return [undefined, undefined, undefined, undefined, undefined];

	// Extract route segments and check their validity
	let [_, modeId, sourceId, offset, flagIds] = routeMatch;
	const mode = modes.find(mode => modeId == mode.id);
	if (mode === undefined
	|| (!mode.hasSource && sourceId !== undefined)
	|| (!mode.hasOffset && offset !== undefined)
	|| (!mode.hasFlags && flagIds !== undefined)
	|| (mode.hasUrl == (urlStr == '')))
		return [undefined, undefined, undefined, undefined, undefined];

	// If the supplied source doesn't exist, clear it so we don't have to worry about it later
	if (sourceId !== undefined && sources[sourceId] === undefined)
		sourceId = undefined;

	// Parse offset as an integer
	offset = parseInt(offset, 10);
	if (isNaN(offset))
		offset = undefined;

	// Clean up and sort flag IDs
	flagIds = flagIds !== undefined ? cleanFlags(flagIds) : '';

	return [urlStr, modeId, sourceId, offset, flagIds];
}

// Join route segments back into a string, ie. mode[-source][_flags]
function buildRoute(modeId, sourceId, offset, flagIds) {
	let routeStr = modeId ?? '';
	if (sourceId) {
		routeStr += '-' + sourceId;
		if (offset)
			routeStr += '+' + offset;
	}
	if (flagIds)
		routeStr += '_' + flagIds;

	return routeStr;
}

// Order flags and remove duplicate/invalid flags
function cleanFlags(flagIds) {
	let newFlagIds = '';
	for (const flag of flags) {
		if (flagIds.includes(flag.id))
			newFlagIds += flag.id;
	}

	if (config.doHoneypot) {
		for (const flagId of '0123456789') {
			if (flagIds.includes(flagId))
				newFlagIds += flagId;
		}
	}

	return newFlagIds;
}

// Attempt to load blocklist file
function loadBlocklist() {
	const blocklist = JSON.parse(Deno.readTextFileSync('data/blocklist_template.json'));
	if (utils.getPathInfo(config.blocklistFile)?.isFile) {
		try { Object.assign(blocklist, JSON.parse(Deno.readTextFileSync(config.blocklistFile))); } catch {}
		utils.logMessage(`loaded blocklist file at ${Deno.realPathSync(config.blocklistFile)}`);
	}

	return blocklist;
}

// If enabled, load honeypot file and transform it into an object
function loadHoneypot() {
	let honeypot = {};
	if (config.doHoneypot && utils.getPathInfo(config.honeypotFile)?.isFile) {
		honeypot = Object.fromEntries(Deno.readTextFileSync(config.honeypotFile).trim().split(/[\r\n]+/).map(line => [line, true]));
		utils.logMessage(`loaded honeypot file at ${Deno.realPathSync(config.honeypotFile)}`);
	}

	return honeypot;
}

// Load HTML templates into memory
function loadTemplates() {
	const templateDefs = JSON.parse(Deno.readTextFileSync('data/templates.json'));
	const templates = {
		compat: {},
		modern: {},
	};

	// Compatibility mode templates
	for (const namespace in templateDefs.compat) {
		templates.compat[namespace] = { main: Deno.readTextFileSync(`templates/${namespace}.html`) };
		for (const fragment of templateDefs.compat[namespace])
			templates.compat[namespace][fragment] = Deno.readTextFileSync(`templates/${namespace}_${fragment}.html`);
	}

	// Modern mode templates
	for (const namespace in templateDefs.modern) {
		templates.modern[namespace] = { main: Deno.readTextFileSync(`templates/modern/${namespace}.html`) };
		for (const fragment of templateDefs.modern[namespace])
			templates.modern[namespace][fragment] = Deno.readTextFileSync(`templates/modern/${namespace}_${fragment}.html`);
	}

	return templates;
}

// Gather the path and type of each file in the static directory
function cacheStaticFileInfo() {
	const staticFileInfo = {};
	for (const dirEntry of walkSync('static', { includeDirs: false }))
		staticFileInfo[dirEntry.path.substring(7)] = {
			path: dirEntry.path,
			type: contentType(dirEntry.path.substring(dirEntry.path.lastIndexOf('.'))) ?? 'application/octet-stream',
		};

	return staticFileInfo;
}

// Return a string representing a percentage of a whole
function getPercentString(part, whole, wholeName) {
	if (part == 0)
		return '';

	let percentString = ' / ';
	let percent = Math.round((part / whole) * 1000) / 10;
	if (percent == 0) {
		percent = 0.1;
		percentString += '&lt;';
	}
	percentString += percent + '% of ' + wholeName;

	return percentString;
}

// Generic class for server errors
class ArchiveError extends Error {
	constructor(status, statusText, message, modernMode = false, options = null) {
		super(message);
		this.name = 'ArchiveError';

		this.status = status;
		this.statusText = statusText;
		this.modernMode = modernMode;
		this.options = options;
	}
}

// 400 Bad Request
class BadRequestError extends ArchiveError {
	constructor(modernMode = false) {
		super(
			400,
			'Bad Request',
			'Your request could not be understood.',
			modernMode,
		);
	}
}

// 403 Forbidden (blocked)
class BlockedError extends ArchiveError {
	constructor(modernMode = false) {
		super(
			403,
			'Forbidden',
			'You are not allowed to access this server.',
			modernMode,
		);
	}
}

// 403 Forbidden (bad hostname)
class BadHostError extends ArchiveError {
	constructor(modernMode = false) {
		super(
			403,
			'Forbidden',
			'Connections through this host are not allowed.',
			modernMode,
		);
	}
}

// 404 Not Found (regular)
class NotFoundError extends ArchiveError {
	constructor(modernMode = false) {
		super(
			404,
			'Not Found',
			'The requested URL does not exist.',
			modernMode,
			[],
		);
	}
}

// 404 Not Found (unarchived URL)
class UnarchivedError extends ArchiveError {
	constructor(url, modernMode = false) {
		const urlSegments = utils.splitUrl(url);
		if (urlSegments.length > 1 && (urlSegments[urlSegments.length - 1].includes('?') || urlSegments[urlSegments.length - 1].includes('.')))
			urlSegments.pop();
		const urlDir = urlSegments.join('/');

		const options = [];
		if (features.includes('browse') && getBrowseInfo(urlDir) !== null)
			options.push(`<li><a href="/browse/${encodeURI(urlDir)}">Browse files in this directory</a></li>`);
		if (features.includes('inlinks') && getInlinksInfo(url)[0].length > 0)
			options.push(`<li><a href="/inlinks/${url}">See which pages link here</a></li>`);
		if (/^(?:https?:\/*)?[^/]+\.[^/]+/i.test(url))
			options.push(`<li><a href="http://web.archive.org/web/0/${url}">Go to the Wayback Machine</a></li>`);

		super(
			404,
			'Unarchived URL',
			`The URL <b>${utils.sanitizeInject(utils.safeDecode(url))}</b> does not exist in the archive.`,
			modernMode,
			options,
		);
	}
}

// 404 Not Found (dead-end link)
class DeadEndError extends ArchiveError {
	constructor(modernMode = false) {
		super(
			404,
			'Dead End',
			'If you reached this page, it means the original destination of the link you followed has been lost.',
			modernMode,
			[],
		)
	}
}