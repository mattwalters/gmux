// A Slides API `Page` resource as compact JSON a caller can read and plan an
// edit from: points instead of EMU, a resolved `box` instead of a transform,
// paragraphs and runs instead of indexed text elements, and a style table so a
// style shared by many runs is written once. Values the API reports but that
// carry no information (the editor's defaults on a shape with no placeholder,
// the styling a link or bold implies) are left out. Each element carries `v`,
// a short hash of its projection, so a later read can tell whether it changed.
//
// This is a port of gslides/slides_markup.py from
// taylorwilsdon/google_workspace_mcp (MIT licence): the projection, its
// defaults and what it leaves out are that project's, learned against the
// live API. Only the hash differs (FNV-1a here, which needs no async digest).
//
// Nothing here talks to Google, and nothing here is trusted text: every string
// in the result came from the presentation, and the tools escape it on the way
// out (src/slides-digest.ts).

export type Json = Record<string, unknown>;

export const obj = (value: unknown): Json | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const EMU_PER_PT = 12700;
const BULLET_INDENT_PT = 36;

/** A point value rounded to 0.01 pt. */
function pt(value: number): number {
	return Math.round(value * 100) / 100;
}

/** Geometry is whole points: finer than the editor's 0.01 inch (0.72 pt). */
function geoPt(value: number): number {
	return Math.round(value);
}

/** A Dimension in points, or undefined when it has no magnitude. EMU unless it says PT. */
export function dimPt(dim: unknown): number | undefined {
	const magnitude = num(obj(dim)?.magnitude);
	if (magnitude === undefined) return undefined;
	return pt((obj(dim)?.unit ?? "EMU") === "EMU" ? magnitude / EMU_PER_PT : magnitude);
}

// --- Geometry ---------------------------------------------------------------

/** (a, b, c, d, tx, ty) in EMU, where x' = a*x + c*y + tx and y' = b*x + d*y + ty. */
type Matrix = readonly [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** The API omits zero-valued fields, so a missing scale is 0, not 1. */
function matrixOf(transform: unknown): Matrix {
	const t = obj(transform);
	if (!t || Object.keys(t).length === 0) return IDENTITY;
	const scale = t.unit === "PT" ? EMU_PER_PT : 1;
	return [
		num(t.scaleX) ?? 0,
		num(t.shearY) ?? 0,
		num(t.shearX) ?? 0,
		num(t.scaleY) ?? 0,
		(num(t.translateX) ?? 0) * scale,
		(num(t.translateY) ?? 0) * scale,
	];
}

/** Parent applied after child. */
function compose(parent: Matrix, child: Matrix): Matrix {
	const [a1, b1, c1, d1, e1, f1] = parent;
	const [a2, b2, c2, d2, e2, f2] = child;
	return [
		a1 * a2 + c1 * b2,
		b1 * a2 + d1 * b2,
		a1 * c2 + c1 * d2,
		b1 * c2 + d1 * d2,
		a1 * e2 + c1 * f2 + e1,
		b1 * e2 + d1 * f2 + f1,
	];
}

/** The element's unrotated bounding box on the page, in points. */
function projectBox(matrix: Matrix, size: unknown): Json {
	const [a, b, c, d, tx, ty] = matrix;
	const width = num(obj(obj(size)?.width)?.magnitude) ?? 0;
	const height = num(obj(obj(size)?.height)?.magnitude) ?? 0;
	const sx = Math.hypot(a, b);
	if (sx === 0) return { x: geoPt(tx / EMU_PER_PT), y: geoPt(ty / EMU_PER_PT), w: 0, h: 0 };
	let sy = (a * d - b * c) / sx;
	// Shear left after removing rotation: zero for scale + rotation + flip.
	const skew = (a * c + b * d) / (sx * sx);
	let rot = (Math.atan2(b, a) * 180) / Math.PI;
	let flip = "";
	if (sy < 0) {
		// A mirror plus a rotation, reported as a vertical flip plus the remaining rotation.
		flip = "v";
		sy = -sy;
	}
	const w = width * sx;
	const h = height * sy;
	const cx = (a * width) / 2 + (c * height) / 2 + tx;
	const cy = (b * width) / 2 + (d * height) / 2 + ty;
	const box: Json = {
		x: geoPt((cx - w / 2) / EMU_PER_PT),
		y: geoPt((cy - h / 2) / EMU_PER_PT),
		w: geoPt(w / EMU_PER_PT),
		h: geoPt(h / EMU_PER_PT),
	};
	rot = ((pt(rot) % 360) + 360) % 360;
	if (rot !== 0 && Math.abs(rot - 360) > 0.005) box.rot = pt(rot);
	if (flip) box.flip = flip;
	if (Math.abs(skew) > 1e-6) box.skewed = true;
	return box;
}

// --- Colours, links, styles -------------------------------------------------

function colorOf(color: unknown): string | undefined {
	const given = obj(color);
	if (!given || Object.keys(given).length === 0) return undefined;
	const opaque = obj(given.opaqueColor) ?? given;
	const theme = str(opaque.themeColor);
	if (theme !== undefined) return theme;
	const rgb = obj(opaque.rgbColor);
	if (!rgb) return undefined;
	const hex = (channel: string) =>
		Math.round((num(rgb[channel]) ?? 0) * 255)
			.toString(16)
			.padStart(2, "0");
	return `#${hex("red")}${hex("green")}${hex("blue")}`;
}

function linkOf(link: unknown): string | undefined {
	const given = obj(link);
	if (!given) return undefined;
	if (typeof given.url === "string") return given.url;
	if (typeof given.pageObjectId === "string") return `slide:${given.pageObjectId}`;
	if (typeof given.relativeLink === "string") return given.relativeLink;
	if (typeof given.slideIndex === "number") return `slide_index:${given.slideIndex}`;
	return undefined;
}

const FLAGS = [
	["bold", "bold"],
	["italic", "italic"],
	["underline", "underline"],
	["strikethrough", "strike"],
	["smallCaps", "small_caps"],
] as const;

/**
 * Locally set run style fields, in projection names. Text with no placeholder
 * parent reports every flag resolved, so only true is information; text that
 * `inherits` reports overrides, so false is too.
 */
function projectTextStyle(style: unknown, inherits: boolean): Json {
	const s = obj(style) ?? {};
	const out: Json = {};
	for (const [api, name] of FLAGS) {
		if (s[api] || (inherits && api in s)) out[name] = Boolean(s[api]);
	}
	if (s.baselineOffset === "SUPERSCRIPT" || s.baselineOffset === "SUBSCRIPT") out.baseline = s.baselineOffset;
	const weighted = obj(s.weightedFontFamily) ?? {};
	const font = str(weighted.fontFamily) || str(s.fontFamily);
	if (font) out.font = font;
	const weight = num(weighted.weight);
	// The API reports weight 700 alongside bold; bold already says it.
	if (weight && weight !== 400 && !(out.bold && weight === 700)) out.weight = weight;
	const size = dimPt(s.fontSize);
	if (size !== undefined) out.size = size;
	const color = colorOf(s.foregroundColor);
	if (color) out.color = color;
	const background = colorOf(s.backgroundColor);
	if (background) out.bg = background;
	const link = linkOf(s.link);
	if (link) {
		out.link = link;
		// Setting a link applies underline and the HYPERLINK colour.
		if (out.underline) delete out.underline;
		if (out.color === "HYPERLINK") delete out.color;
	}
	return out;
}

/** `value` as JSON with every object's keys in order, so equal values spell the same. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	const given = obj(value);
	if (!given) return JSON.stringify(value ?? null);
	return `{${Object.keys(given)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonical(given[key])}`)
		.join(",")}}`;
}

/** Interns run styles as s1, s2, ... in first-use order. */
class StyleTable {
	private readonly byKey = new Map<string, string>();
	readonly entries: Record<string, Json> = {};

	ref(style: Json): string {
		const key = canonical(style);
		let alias = this.byKey.get(key);
		if (alias === undefined) {
			alias = `s${this.byKey.size + 1}`;
			this.byKey.set(key, alias);
			this.entries[alias] = style;
		}
		return alias;
	}
}

/** Interns API list ids as L1, L2, ... within one response. */
class ListTable {
	private readonly byId = new Map<string, string>();

	ref(listId: string): string {
		let alias = this.byId.get(listId);
		if (alias === undefined) {
			alias = `L${this.byId.size + 1}`;
			this.byId.set(listId, alias);
		}
		return alias;
	}
}

// --- Text -------------------------------------------------------------------

const PARA_FIELDS = [
	["alignment", "align"],
	["spaceAbove", "space_above"],
	["spaceBelow", "space_below"],
	["lineSpacing", "line_spacing"],
	["indentStart", "indent_start"],
	["indentFirstLine", "indent_first_line"],
	["indentEnd", "indent_end"],
	["direction", "direction"],
] as const;

function paragraphProps(style: Json, level: number | undefined, defaults: Json | undefined, inherits: boolean): Json {
	const props: Json = {};
	for (const [api, name] of PARA_FIELDS) {
		if (!(api in style)) continue;
		let value = style[api];
		const dimension = obj(value);
		if (dimension) {
			// A dimension with no magnitude is zero: an override only on
			// inheriting text, the editor default elsewhere.
			value = dimPt(inherits ? { magnitude: 0, ...dimension } : dimension);
			if (value === undefined) continue;
		} else if (api === "lineSpacing") {
			const spacing = num(value);
			if (spacing === undefined) continue;
			value = pt(spacing);
		} else if (api === "direction" && value === "LEFT_TO_RIGHT") {
			continue;
		}
		if (defaults && defaults[name] === value) continue;
		props[name] = value;
	}
	if (level !== undefined) {
		// The indent a bullet puts there is not a paragraph prop.
		if (props.indent_start === pt(BULLET_INDENT_PT * (level + 1))) delete props.indent_start;
		if (props.indent_first_line === pt(BULLET_INDENT_PT * level + 18)) delete props.indent_first_line;
	}
	return props;
}

function runStyle(style: unknown, scale: number, inherits: boolean): Json {
	const out = projectTextStyle(style, inherits);
	if (scale !== 1 && typeof out.size === "number") out.size = pt(out.size * scale);
	return out;
}

type Run = [content: string | Json, style: Json];

function mergeRuns(runs: Run[]): Run[] {
	const merged: Run[] = [];
	for (const [content, style] of runs) {
		const last = merged.at(-1);
		if (last && typeof content === "string" && typeof last[0] === "string" && canonical(last[1]) === canonical(style)) {
			last[0] += content;
		} else {
			merged.push([content, style]);
		}
	}
	return merged;
}

interface TextOptions {
	glyphs?: Record<string, Record<string, string>>;
	scale?: number;
	/** Paragraph props the API reports on every paragraph of a shape with no placeholder, omitted when they match. */
	paraDefaults?: Json;
	/** Text in a placeholder, whose false and zero values are overrides of its parent. */
	inherits?: boolean;
}

/** A text body as a list of paragraphs, terminal newline implicit. */
function projectText(text: unknown, styles: StyleTable, lists: ListTable, options: TextOptions = {}): unknown[] {
	const { glyphs, scale = 1, paraDefaults, inherits = false } = options;
	const paragraphs: { runs: Run[]; props: Json }[] = [];
	let current: { runs: Run[]; props: Json } | undefined;

	for (const raw of list(obj(text)?.textElements)) {
		const element = obj(raw) ?? {};
		const marker = obj(element.paragraphMarker);
		if (marker) {
			const bullet = obj(marker.bullet);
			let level: number | undefined;
			const props: Json = {};
			if (bullet) {
				level = num(bullet.nestingLevel) ?? 0;
				const alias = lists.ref(str(bullet.listId) ?? "");
				props.bullet = { list: alias, level };
				const glyph = (str(bullet.glyph) ?? "").trim();
				if (glyphs && glyph) {
					glyphs[alias] ??= {};
					glyphs[alias][String(level)] ??= glyph;
				}
			}
			Object.assign(props, paragraphProps(obj(marker.style) ?? {}, level, paraDefaults, inherits));
			current = { runs: [], props };
			paragraphs.push(current);
			continue;
		}
		if (!current) {
			current = { runs: [], props: {} };
			paragraphs.push(current);
		}
		const run = obj(element.textRun);
		const auto = obj(element.autoText);
		if (run) {
			let content = str(run.content) ?? "";
			if (content.endsWith("\n")) content = content.slice(0, -1);
			if (!content) continue;
			current.runs.push([content, runStyle(run.style, scale, inherits)]);
		} else if (auto) {
			current.runs.push([{ auto: str(auto.type) ?? "SLIDE_NUMBER" }, runStyle(auto.style, scale, inherits)]);
		}
	}

	const out: unknown[] = [];
	for (const paragraph of paragraphs) {
		const runs: (string | Json)[] = [];
		for (const [content, style] of mergeRuns(paragraph.runs)) {
			const styled = Object.keys(style).length > 0;
			if (typeof content !== "string") runs.push(styled ? { ...content, s: styles.ref(style) } : { ...content });
			else if (styled) runs.push({ text: content, s: styles.ref(style) });
			else runs.push(content);
		}
		const { props } = paragraph;
		const only = runs.length === 1 ? runs[0] : undefined;
		if (Object.keys(props).length === 0 && runs.length <= 1) {
			if (only === undefined) out.push("");
			else if (typeof only === "string") out.push(only);
			else out.push("auto" in only ? { runs } : only);
		} else if (typeof only === "object" && "text" in only) out.push({ ...only, ...props });
		else if (typeof only === "string") out.push({ text: only, ...props });
		else if (runs.length === 0) out.push({ text: "", ...props });
		else out.push({ runs, ...props });
	}
	// An empty body is [""]; a body that is only an empty paragraph is too.
	return out.length > 0 ? out : [""];
}

// --- Elements ---------------------------------------------------------------

/**
 * A solid fill: a colour, {color, alpha} when translucent, or "none". A fill
 * with alpha 0 draws nothing, so it reads as "none", the same as a fill that
 * is not rendered.
 */
function solidOf(solid: Json): string | Json | undefined {
	const alpha = num(solid.alpha) ?? 1;
	if (alpha === 0) return "none";
	const color = colorOf(solid.color);
	if (!color) return undefined;
	return alpha < 1 ? { color, alpha: pt(alpha) } : color;
}

function shapeProps(props: Json): Json {
	const out: Json = {};
	const fill = obj(props.shapeBackgroundFill) ?? {};
	if (fill.propertyState === "NOT_RENDERED") out.fill = "none";
	else if (fill.propertyState !== "INHERIT" && obj(fill.solidFill)) {
		const solid = solidOf(obj(fill.solidFill) ?? {});
		if (solid) out.fill = solid;
	}
	const outline = obj(props.outline) ?? {};
	if (outline.propertyState === "NOT_RENDERED") out.outline = "none";
	else if (outline.propertyState !== "INHERIT" && Object.keys(outline).length > 0) {
		const o: Json = {};
		const solid = solidOf(obj(obj(outline.outlineFill)?.solidFill) ?? {});
		if (solid === "none") out.outline = "none";
		else if (typeof solid === "object") Object.assign(o, solid);
		else if (solid) o.color = solid;
		const weight = dimPt(outline.weight);
		if (weight !== undefined) o.weight = weight;
		if (outline.dashStyle && outline.dashStyle !== "SOLID") o.dash = outline.dashStyle;
		if (Object.keys(o).length > 0 && out.outline !== "none") out.outline = o;
	}
	if (props.contentAlignment) out.content_align = props.contentAlignment;
	const link = linkOf(props.link);
	if (link) out.link = link;
	const autofit = obj(props.autofit) ?? {};
	const scale = num(autofit.fontScale) ?? 1;
	if (autofit.autofitType === "SHAPE_AUTOFIT") out.autofit = "grow";
	else if (autofit.autofitType === "TEXT_AUTOFIT" || scale < 1) {
		// The slide shape reports the scale it is displayed at even when the
		// shrink setting is inherited from its placeholder parent.
		const shrink: Json = { type: "shrink", scale: pt(scale) };
		const reduction = num(autofit.lineSpacingReduction);
		if (reduction) shrink.line_spacing_reduction = pt(reduction);
		out.autofit = shrink;
	}
	return out;
}

/**
 * Every page element in z-order, groups before their children, with the
 * groups it sits in (outermost first). The one walker the Slides code uses.
 */
export function walkElements(elements: unknown, ancestors: Json[] = []): [element: Json, ancestors: Json[]][] {
	const found: [Json, Json[]][] = [];
	for (const raw of list(elements)) {
		const element = obj(raw);
		if (!element) continue;
		found.push([element, ancestors]);
		const children = list(obj(element.elementGroup)?.children);
		if (children.length > 0) found.push(...walkElements(children, [...ancestors, element]));
	}
	return found;
}

/** A placeholder's type, with its index when the layout repeats the type. */
export function placeholderKey(element: Json): string | undefined {
	const placeholder = obj(obj(element.shape)?.placeholder);
	if (!placeholder || Object.keys(placeholder).length === 0) return undefined;
	const type = str(placeholder.type) ?? "";
	return placeholder.index ? `${type}:${String(placeholder.index)}` : type;
}

const KINDS = [
	["shape", "shape"],
	["table", "table"],
	["image", "image"],
	["line", "line"],
	["elementGroup", "group"],
	["sheetsChart", "chart"],
	["video", "video"],
	["wordArt", "wordArt"],
	["speakerSpotlight", "speakerSpotlight"],
] as const;

export function elementKind(element: Json): string {
	return KINDS.find(([api]) => api in element)?.[1] ?? "unknown";
}

/** `"bullet": level` when every bulleted paragraph is in one list. */
function bulletShorthand(body: unknown[]): unknown[] {
	const bulletOf = (paragraph: unknown) => obj(obj(paragraph)?.bullet);
	const lists = new Set(body.map((paragraph) => bulletOf(paragraph)?.list).filter((alias) => alias !== undefined));
	if (lists.size !== 1) return body;
	return body.map((paragraph) => {
		const bullet = bulletOf(paragraph);
		return bullet ? { ...(paragraph as Json), bullet: bullet.level } : paragraph;
	});
}

/**
 * Canonical form: style aliases resolved, and each bullet's list alias
 * replaced by the glyph it renders, so `v` doesn't move when only an alias
 * does.
 */
function resolve(value: unknown, styles: Record<string, Json>, lists?: Json): unknown {
	if (Array.isArray(value)) return value.map((item) => resolve(item, styles, lists));
	const given = obj(value);
	if (!given) return value;
	const scoped = obj(given.lists) ?? lists;
	const out: Json = {};
	for (const [key, inner] of Object.entries(given)) {
		if (key === "v" || key === "group" || key === "lists") continue;
		if (key === "s" && typeof inner === "string") Object.assign(out, styles[inner] ?? {});
		else if (key === "bullet") {
			const bullet = obj(inner);
			const alias = bullet ? str(bullet.list) : Object.keys(scoped ?? {})[0];
			const level = bullet ? bullet.level : inner;
			const glyphs = obj(obj(scoped?.[alias ?? ""])?.glyphs) ?? {};
			out.bullet = { level, glyph: glyphs[String(level)] ?? null };
		} else out[key] = resolve(inner, styles, scoped);
	}
	return out;
}

/** Eight hex digits that change when the element's projection does (FNV-1a over its canonical JSON). */
export function version(element: Json, styles: Record<string, Json>): string {
	const text = canonical(resolve(element, styles));
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

class Projector {
	readonly styles = new StyleTable();
	readonly lists = new ListTable();

	element(element: Json, parent: Matrix = IDENTITY, groupId?: string): Json {
		const matrix = compose(parent, matrixOf(element.transform));
		const kind = elementKind(element);
		// A shape's kind is implied by its "shape" type; other kinds name it.
		const out: Json = {};
		if (kind !== "shape") out.kind = kind;
		if (groupId) out.group = groupId;

		if (kind === "group") {
			out.children = list(obj(element.elementGroup)?.children).map((child) => this.element(obj(child) ?? {}, matrix));
		} else if (kind === "table") {
			Object.assign(out, this.table(obj(element.table) ?? {}, matrix));
		} else {
			out.box = projectBox(matrix, element.size);
		}

		if (kind === "shape") {
			const shape = obj(element.shape) ?? {};
			const textBox = shape.shapeType === "TEXT_BOX";
			// No "shape" means TEXT_BOX, the commonest type.
			if (!textBox) out.shape = shape.shapeType;
			const placeholder = placeholderKey(element);
			if (placeholder !== undefined) out.placeholder = placeholder;
			const props = shapeProps(obj(shape.shapeProperties) ?? {});
			if (placeholder === undefined) {
				// A shape with no placeholder parent reports the editor's default
				// for a new shape: only a change from it is information.
				if (props.content_align === (textBox ? "TOP" : "MIDDLE")) delete props.content_align;
				// New text boxes have no fill and no outline.
				if (textBox && props.fill === "none") delete props.fill;
				if (textBox && props.outline === "none") delete props.outline;
			}
			const scale = num(obj(props.autofit)?.scale) || 1;
			Object.assign(out, props);
			if ("text" in shape) {
				const glyphs: Record<string, Record<string, string>> = {};
				// Resolved values the API reports on a shape with no placeholder: the editor's defaults.
				const paraDefaults =
					placeholder === undefined ? { align: textBox ? "START" : "CENTER", line_spacing: 100 } : undefined;
				out.text = bulletShorthand(
					projectText(shape.text, this.styles, this.lists, {
						glyphs,
						scale,
						paraDefaults,
						inherits: placeholder !== undefined,
					}),
				);
				if (Object.keys(glyphs).length > 0) {
					out.lists = Object.fromEntries(Object.entries(glyphs).map(([alias, levels]) => [alias, { glyphs: levels }]));
				}
			}
		} else if (kind === "image") {
			const source = str(obj(element.image)?.sourceUrl);
			if (source) out.src = source;
		} else if (kind === "line") {
			const category = str(obj(element.line)?.lineCategory);
			if (category && category !== "STRAIGHT") out.category = category;
		}

		const alt: Json = {};
		if (element.title) alt.title = element.title;
		if (element.description) alt.description = element.description;
		if (Object.keys(alt).length > 0) out.alt = alt;
		const id = element.objectId ?? null;
		return { id, v: version({ id, ...out }, this.styles.entries), ...out };
	}

	private table(table: Json, matrix: Matrix): Json {
		const columns = num(table.columns) ?? 0;
		const covered = new Set<string>();
		const rows = list(table.tableRows).map((rawRow, r) => {
			// The API returns a merged cell once and omits the cells it covers.
			const cells: unknown[] = Array.from({ length: columns }, () => null);
			for (const rawCell of list(obj(rawRow)?.tableCells)) {
				const cell = obj(rawCell) ?? {};
				const location = obj(cell.location) ?? {};
				const row = num(location.rowIndex) ?? r;
				const column = num(location.columnIndex) ?? 0;
				if (covered.has(`${row},${column}`)) continue;
				const body = projectText(cell.text, this.styles, this.lists);
				const rowSpan = num(cell.rowSpan) ?? 1;
				const columnSpan = num(cell.columnSpan) ?? 1;
				if (rowSpan > 1 || columnSpan > 1) {
					for (let i = 0; i < rowSpan; i++) {
						for (let j = 0; j < columnSpan; j++) {
							if (i || j) covered.add(`${row + i},${column + j}`);
						}
					}
					cells[column] = { text: body, span: [rowSpan, columnSpan] };
				} else if (body.length === 1 && typeof body[0] === "string") cells[column] = body[0];
				else cells[column] = { text: body };
			}
			return { r, cells };
		});
		return {
			box: { x: geoPt(matrix[4] / EMU_PER_PT), y: geoPt(matrix[5] / EMU_PER_PT) },
			col_widths: list(table.tableColumns).map((column) => geoPt(dimPt(obj(column)?.columnWidth) ?? 0)),
			row_heights: list(table.tableRows).map((row) => geoPt(dimPt(obj(row)?.rowHeight) ?? 0)),
			columns: Array.from({ length: columns }, (_, index) => index),
			rows,
		};
	}
}

/**
 * The editable projection of a page, whole or scoped to `targets`: element
 * ids, and `notes` for the speaker notes. A target inside a group comes back
 * with absolute geometry and its `group` id; a target that is a group comes
 * back with its descendants.
 */
export function projectPage(page: Json, pageSize?: unknown, targets?: string[]): Json {
	const projector = new Projector();
	const head: Json = { page_id: page.objectId ?? null };
	const size = obj(pageSize);
	if (size) head.page_size = { w: dimPt(size.width) ?? null, h: dimPt(size.height) ?? null };
	const body: Json = {};
	let wantNotes = true;
	if (targets === undefined) {
		body.elements = walkElements(page.pageElements)
			.filter(([, ancestors]) => ancestors.length === 0)
			.map(([element]) => projector.element(element));
	} else {
		const wanted = new Set(targets);
		const elements: Json[] = [];
		for (const [element, ancestors] of walkElements(page.pageElements)) {
			if (!wanted.has(str(element.objectId) ?? "")) continue;
			if (ancestors.some((group) => wanted.has(str(group.objectId) ?? ""))) continue;
			const parent = ancestors.reduce<Matrix>((matrix, group) => compose(matrix, matrixOf(group.transform)), IDENTITY);
			elements.push(projector.element(element, parent, str(ancestors.at(-1)?.objectId)));
		}
		body.elements = elements;
		wantNotes = wanted.has("notes");
	}

	if (wantNotes) {
		const notesPage = obj(obj(page.slideProperties)?.notesPage) ?? {};
		const notesId = obj(notesPage.notesProperties)?.speakerNotesObjectId;
		for (const raw of list(notesPage.pageElements)) {
			const element = obj(raw);
			const shape = obj(element?.shape);
			if (!element || !shape || notesId === undefined || element.objectId !== notesId) continue;
			const text = projectText(shape.text, projector.styles, projector.lists, { inherits: true });
			if (text.length === 1 && text[0] === "") continue;
			body.notes = { v: version({ text }, projector.styles.entries), text };
		}
	}
	const styles = projector.styles.entries;
	return Object.keys(styles).length > 0 ? { ...head, styles, ...body } : { ...head, ...body };
}

/**
 * The raw Page resource with pageElements limited to `targets`. A target
 * inside a group is returned on its own, with its transform still relative to
 * the group; a target that is a group keeps its descendants. Speaker notes are
 * kept only when `notes` is a target.
 */
export function prunePage(page: Json, targets: string[]): Json {
	const wanted = new Set(targets);
	const { pageElements, ...pruned } = page;
	pruned.pageElements = walkElements(pageElements)
		.filter(
			([element, ancestors]) =>
				wanted.has(str(element.objectId) ?? "") && !ancestors.some((group) => wanted.has(str(group.objectId) ?? "")),
		)
		.map(([element]) => element);
	const slideProperties = obj(pruned.slideProperties);
	if (!wanted.has("notes") && slideProperties) {
		const { notesPage: _, ...rest } = slideProperties;
		pruned.slideProperties = rest;
	}
	return pruned;
}

/** The targets that aren't on the page: neither an element id nor `notes`. */
export function missingTargets(page: Json, targets: string[]): string[] {
	const present = new Set(walkElements(page.pageElements).map(([element]) => str(element.objectId)));
	return targets.filter((target) => target !== "notes" && !present.has(target));
}
