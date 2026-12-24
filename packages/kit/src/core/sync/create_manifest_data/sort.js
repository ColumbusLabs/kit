import { decode_escape_sequence, get_route_segments } from '../../../utils/routing.js';

/**
 * @typedef {{
 *   type: 'static' | 'required' | 'optional' | 'rest';
 *   content: string;
 *   matched: boolean;
 * }} Part
 */

/**
 * @typedef {Part[]} Segment
 */

const EMPTY = { type: 'static', content: '', matched: false };

/** @param {import('types').RouteData[]} routes */
export function sort_routes(routes) {
	routes.sort((route_a, route_b) => compare(route_a, route_b, false));

	// Routes without parameters are ordered as before, when escapes were compared as written.
	// They are reordered among themselves only, within runs of consecutive parameterless
	// routes, so their position relative to routes with parameters is unchanged.
	let start = 0;
	while (start < routes.length) {
		if (!is_paramless(routes[start])) {
			start += 1;
			continue;
		}

		let end = start + 1;
		while (end < routes.length && is_paramless(routes[end])) end += 1;

		if (end - start > 1) {
			const run = routes.slice(start, end).sort((a, b) => compare(a, b, true));
			for (let k = 0; k < run.length; k += 1) routes[start + k] = run[k];
		}

		start = end;
	}

	return routes;
}

/** @type {Map<string, Segment[]>} */
const decoded_cache = new Map();

/** @type {Map<string, Segment[]>} */
const legacy_cache = new Map();

/**
 * Compare two routes. With `[legacy]`, escapes are treated as they were before,
 * as if they were parameters. Otherwise escapes are decoded into static text.
 * @param {import('types').RouteData} route_a
 * @param {import('types').RouteData} route_b
 * @param {boolean} legacy
 */
function compare(route_a, route_b, legacy) {
	const segments_a = get_segments(route_a.id, legacy);
	const segments_b = get_segments(route_b.id, legacy);

	for (let i = 0; i < Math.max(segments_a.length, segments_b.length); i += 1) {
		const segment_a = segments_a[i] ?? [EMPTY];
		const segment_b = segments_b[i] ?? [EMPTY];

		for (let j = 0; j < Math.max(segment_a.length, segment_b.length); j += 1) {
			const a = segment_a[j];
			const b = segment_b[j];

			// first part of each segment is always static
			// (though it may be the empty string), then
			// it alternates between dynamic and static
			// (i.e. [foo][bar] is disallowed)
			const dynamic = j % 2 === 1;

			if (dynamic) {
				if (!a) return -1;
				if (!b) return +1;

				// get the next static chunk, so we can handle [...rest] edge cases
				const next_a = segment_a[j + 1].content || segments_a[i + 1]?.[0].content;
				const next_b = segment_b[j + 1].content || segments_b[i + 1]?.[0].content;

				// `[...rest]/x` outranks `[...rest]`
				if (a.type === 'rest' && b.type === 'rest') {
					if (next_a && next_b) continue;
					if (next_a) return -1;
					if (next_b) return +1;
				}

				// `[...rest]/x` outranks `[required]` or `[required]/[required]`
				// but not `[required]/x`
				if (a.type === 'rest') {
					return next_a && !next_b ? -1 : +1;
				}

				if (b.type === 'rest') {
					return next_b && !next_a ? +1 : -1;
				}

				// part with matcher outranks one without
				if (a.matched !== b.matched) {
					return a.matched ? -1 : +1;
				}

				if (a.type !== b.type) {
					// `[...rest]` has already been accounted for, so here
					// we're comparing between `[required]` and `[[optional]]`
					if (a.type === 'required') return -1;
					if (b.type === 'required') return +1;
				}
			} else if (a.content !== b.content) {
				// shallower path outranks deeper path
				if (a === EMPTY) return -1;
				if (b === EMPTY) return +1;

				return sort_static(a.content, b.content);
			}
		}
	}

	return route_a.id < route_b.id ? +1 : -1;
}

/**
 * @param {string} id
 * @param {boolean} legacy
 */
function get_segments(id, legacy) {
	const cache = legacy ? legacy_cache : decoded_cache;

	if (!cache.has(id)) {
		cache.set(
			id,
			split_route_id(id).map((segment) => split(segment, legacy))
		);
	}

	return /** @type {Segment[]} */ (cache.get(id));
}

/**
 * Split a segment into static and dynamic parts. Unless `[legacy]` is set,
 * `[x+nn]` and `[u+nnnn]` escapes are decoded and kept as part of the static text.
 * @param {string} id
 * @param {boolean} legacy
 */
function split(id, legacy) {
	/** @type {Part[]} */
	const parts = [];

	let i = 0;
	let static_content = '';
	while (i <= id.length) {
		const start = id.indexOf('[', i);
		if (start === -1) {
			parts.push({ type: 'static', content: static_content + id.slice(i), matched: false });
			break;
		}

		static_content += id.slice(i, start);

		const type = id[start + 1] === '[' ? 'optional' : id[start + 1] === '.' ? 'rest' : 'required';
		const delimiter = type === 'optional' ? ']]' : ']';
		const end = id.indexOf(delimiter, start);

		if (end === -1) {
			throw new Error(`Invalid route ID ${id}`);
		}

		const content = id.slice(start, (i = end + delimiter.length));

		if (
			!legacy &&
			type === 'required' &&
			(content.startsWith('[x+') || content.startsWith('[u+'))
		) {
			static_content += decode_escape_sequence(content.slice(3, -1));
			continue;
		}

		parts.push({ type: 'static', content: static_content, matched: false });
		static_content = '';

		parts.push({
			type,
			content,
			matched: content.includes('=')
		});
	}

	return parts;
}

/** @type {Map<string, boolean>} */
const paramless_cache = new Map();

/**
 * Whether a route has no parameters once `[x+nn]` and `[u+nnnn]` escapes are decoded
 * @param {import('types').RouteData} route
 */
function is_paramless(route) {
	if (!paramless_cache.has(route.id)) {
		// escapes are literal characters, so remove them before looking for parameters
		const without_escapes = route.id.replace(/\[(?:x|u)\+[^\]]+\]/g, '');
		paramless_cache.set(
			route.id,
			!split_route_id(without_escapes).some((segment) => segment.includes('['))
		);
	}

	return /** @type {boolean} */ (paramless_cache.get(route.id));
}

/** @param {string} id */
function split_route_id(id) {
	return get_route_segments(
		id
			// remove all [[optional]] parts unless they're at the very end
			// or it ends with a route group
			.replace(/\[\[[^\]]+\]\](?!(?:\/\([^/]+\))*$)/g, '')
	).filter(Boolean);
}

/**
 * Sort two strings lexicographically, except `foobar` outranks `foo`
 * @param {string} a
 * @param {string} b
 */
function sort_static(a, b) {
	if (a === b) return 0;

	for (let i = 0; true; i += 1) {
		const char_a = a[i];
		const char_b = b[i];

		if (char_a !== char_b) {
			if (char_a === undefined) return +1;
			if (char_b === undefined) return -1;
			return char_a < char_b ? -1 : +1;
		}
	}
}
