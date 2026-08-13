/**
 * Font styling for the built-in LaTeX renderer.
 *
 * Pi's TUI Markdown renderer converts LaTeX math to Unicode itself, but treats
 * every font command except `\mathbb` as a plain wrapper (content returned
 * unstyled) and its script tables only cover lowercase letters and digits.
 *
 * This module rewrites font commands to real Unicode mathematical-alphanumeric
 * glyphs (U+1D400–U+1D7FF), tuned for PragmataPro, leaving every other LaTeX
 * construct — fractions, limits, matrices, symbols, accents, relations — for
 * the built-in renderer to own. It runs only inside closed math spans, so
 * streaming output and code are never disturbed.
 */

type StringMap = Readonly<Record<string, string>>;
type Font = (character: string) => string | undefined;

// Base Greek command → glyph, used to resolve `\alpha` etc. inside a font arg
// so the active font's styled-Greek map can apply (e.g. boldsymbol α → 𝛂).
const greek: StringMap = {
	alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ϵ",
	zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
	lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", omicron: "ο", pi: "π", varpi: "ϖ",
	rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ",
	phi: "φ", varphi: "ϕ", chi: "χ", psi: "ψ", omega: "ω", varkappa: "ϰ",
	Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
	Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω", varTheta: "ϴ",
};

// The styled Greek alphabets are contiguous in Unicode. This order follows the
// blocks exactly, including variant symbols. PragmataPro 0.903 has every glyph.
const greekAlphabetOrder = [
	..."ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡϴΣΤΥΦΧΨΩ∇",
	..."αβγδεζηθικλμνξοπρςστυφχψω∂ϵϑϰϕϱϖ",
];

function makeAlphabet(
	upperStart: number,
	lowerStart: number,
	digitStart?: number,
	exceptions: StringMap = {},
): Font {
	return (character) => {
		if (exceptions[character]) return exceptions[character];
		const code = character.codePointAt(0);
		if (code === undefined) return undefined;
		if (code >= 65 && code <= 90) return String.fromCodePoint(upperStart + code - 65);
		if (code >= 97 && code <= 122) return String.fromCodePoint(lowerStart + code - 97);
		if (digitStart !== undefined && code >= 48 && code <= 57) {
			return String.fromCodePoint(digitStart + code - 48);
		}
		return undefined;
	};
}

function addGreek(font: Font, greekStart: number): Font {
	const styledGreek = new Map(greekAlphabetOrder.map((character, index) => [character, String.fromCodePoint(greekStart + index)]));
	return (character) => font(character) ?? styledGreek.get(character);
}

const fonts: Readonly<Record<string, Font>> = {
	mathbb: makeAlphabet(0x1d538, 0x1d552, 0x1d7d8, {
		C: "ℂ", H: "ℍ", N: "ℕ", P: "ℙ", Q: "ℚ", R: "ℝ", Z: "ℤ",
	}),
	mathbf: addGreek(makeAlphabet(0x1d400, 0x1d41a, 0x1d7ce), 0x1d6a8),
	boldsymbol: addGreek(makeAlphabet(0x1d400, 0x1d41a, 0x1d7ce), 0x1d6a8),
	mathit: addGreek(makeAlphabet(0x1d434, 0x1d44e, undefined, { h: "ℎ" }), 0x1d6e2),
	mathbfit: addGreek(makeAlphabet(0x1d468, 0x1d482), 0x1d71c),
	mathcal: makeAlphabet(0x1d49c, 0x1d4b6, undefined, {
		B: "ℬ", E: "ℰ", F: "ℱ", H: "ℋ", I: "ℐ", L: "ℒ", M: "ℳ", R: "ℛ",
		e: "ℯ", g: "ℊ", o: "ℴ",
	}),
	mathscr: makeAlphabet(0x1d49c, 0x1d4b6, undefined, {
		B: "ℬ", E: "ℰ", F: "ℱ", H: "ℋ", I: "ℐ", L: "ℒ", M: "ℳ", R: "ℛ",
		e: "ℯ", g: "ℊ", o: "ℴ",
	}),
	mathfrak: makeAlphabet(0x1d504, 0x1d51e, undefined, {
		C: "ℭ", H: "ℌ", I: "ℑ", R: "ℜ", Z: "ℨ",
	}),
	mathbffrak: makeAlphabet(0x1d56c, 0x1d586),
	mathsf: makeAlphabet(0x1d5a0, 0x1d5ba, 0x1d7e2),
	mathsfbf: addGreek(makeAlphabet(0x1d5d4, 0x1d5ee, 0x1d7ec), 0x1d756),
	mathsfit: makeAlphabet(0x1d608, 0x1d622),
	mathbfsfit: addGreek(makeAlphabet(0x1d63c, 0x1d656), 0x1d790),
	mathtt: makeAlphabet(0x1d670, 0x1d68a, 0x1d7f6),
};

const fontAliases: StringMap = {
	bb: "mathbb", bf: "mathbf", bfit: "mathbfit", cal: "mathcal", scr: "mathscr",
	frak: "mathfrak", sf: "mathsf", tt: "mathtt", bm: "boldsymbol",
	symbb: "mathbb", symbf: "mathbf", symit: "mathit", symbfit: "mathbfit",
	symcal: "mathcal", symscr: "mathscr", symfrak: "mathfrak", symbffrak: "mathbffrak",
	symsf: "mathsf", symsfbf: "mathsfbf", symsfit: "mathsfit", symbfsfit: "mathbfsfit",
	symtt: "mathtt",
};

function fontNameOf(command: string): string | undefined {
	return fonts[command] ? command : fontAliases[command];
}

interface Group {
	content: string;
	end: number;
}

function parseGroup(text: string, start: number): Group | null {
	if (text[start] !== "{") return null;
	let depth = 1;
	for (let i = start + 1; i < text.length; i += 1) {
		if (text[i] === "\\") {
			i += 1;
			continue;
		}
		if (text[i] === "{") depth += 1;
		else if (text[i] === "}" && --depth === 0) {
			return { content: text.slice(start + 1, i), end: i + 1 };
		}
	}
	return null;
}

function readCommand(text: string, slash: number): { name: string; end: number } {
	let end = slash + 1;
	while (end < text.length && /[A-Za-z]/.test(text[end]!)) end += 1;
	return { name: text.slice(slash + 1, end), end };
}

function skipHorizontalSpace(text: string, start: number): number {
	let i = start;
	while (text[i] === " " || text[i] === "\t") i += 1;
	return i;
}

/**
 * Walk a math expression, applying the active `font` (if any) to literal
 * letters, digits, and resolved Greek commands. Font commands switch the font
 * for their argument (the outer font does not apply — matching LaTeX encoding
 * semantics). Script arguments (`^`/`_`) are emitted raw so the built-in
 * renderer keeps converting them. Other commands (`\frac`, `\sum`, `\hat`, …)
 * are left for the built-in.
 */
function walk(expression: string, font: Font | undefined): string {
	let out = "";
	let i = 0;
	while (i < expression.length) {
		const character = expression[i]!;
		if (character === "\\") {
			const command = readCommand(expression, i);
			const switched = fontNameOf(command.name);
			if (switched) {
				const argumentStart = skipHorizontalSpace(expression, command.end);
				const group = parseGroup(expression, argumentStart);
				if (group) {
					out += walk(group.content, fonts[switched]!);
					i = group.end;
					continue;
				}
				const single = expression[argumentStart];
				if (single && /[A-Za-z0-9]/.test(single)) {
					out += fonts[switched]!(single) ?? single;
					i = argumentStart + 1;
					continue;
				}
				out += expression.slice(i, command.end);
				i = command.end;
				continue;
			}
			if (font) {
				const baseGlyph = greek[command.name];
				if (baseGlyph !== undefined) {
					out += font(baseGlyph) ?? baseGlyph;
					i = command.end;
					continue;
				}
			}
			out += expression.slice(i, command.end);
			i = command.end;
			continue;
		}
		if (character === "^" || character === "_") {
			out += character;
			i += 1;
			// Consume one script atom raw (no styling): a brace group, a command,
			// or a single character. Unicode has no bold super/subscripts anyway,
			// so leaving them for the built-in is the correct outcome.
			const atomStart = skipHorizontalSpace(expression, i);
			if (expression[atomStart] === "{") {
				const group = parseGroup(expression, atomStart);
				if (group) {
					out += expression.slice(i, group.end);
					i = group.end;
					continue;
				}
			}
			if (expression[atomStart] === "\\") {
				const command = readCommand(expression, atomStart);
				out += expression.slice(i, command.end);
				i = command.end;
				continue;
			}
			if (atomStart < expression.length) {
				out += expression.slice(i, atomStart + 1);
				i = atomStart + 1;
				continue;
			}
			continue;
		}
		if (character === "{") {
			const group = parseGroup(expression, i);
			if (group) {
				out += `{${walk(group.content, font)}}`;
				i = group.end;
				continue;
			}
		}
		out += font ? (font(character) ?? character) : character;
		i += 1;
	}
	return out;
}

/** Rewrite font commands in a math expression; leave all other LaTeX intact. */
export function convertFonts(expression: string): string {
	return walk(expression, undefined);
}
