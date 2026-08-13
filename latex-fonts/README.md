# latex-fonts

Font styling for pi's built-in LaTeX renderer.

Pi's TUI Markdown renderer already converts LaTeX math to Unicode — stacked
fractions, operator limits, matrices, cases, accents, symbols, and graceful
fallback for anything it cannot render. It styles only `\mathbb`, though, and
treats every other font command as plain text. This extension layers real
Unicode mathematical-alphanumeric glyphs on top (`\mathbf`, `\mathcal`,
`\mathfrak`, `\mathscr`, `\mathit`, `\mathsf`, `\mathtt`, `\boldsymbol`, …),
tuned for PragmataPro.

It registers a single display-only markdown transformer that runs before the
built-in renderer. Inside closed math spans only (`$…$`, `$$…$$`, `\(…\)`,
`\[…\]`), it rewrites font commands to glyphs and leaves every other LaTeX
construct — fractions, limits, matrices, relations, accents — for the built-in
to own. The original message, session JSONL, and model context are never
touched. Code spans and fenced code are never converted.

Two consequences of cooperating at the input layer:

- Font commands wrapping a literal argument are fully styled:
  `\mathbf{x}` → 𝐱, `\mathcal{L}` → ℒ, `\boldsymbol{\alpha+\beta}` → 𝛂+𝛃.
- Font commands wrapping another command that the built-in would resolve
  degrade to the built-in's plain result when that command is not a Greek
  letter: `\mathbf{\sum}` → ∑ (unstyled), since the glyph only materializes
  inside the renderer. Greek inside a font arg is resolved and styled, so
  `\boldsymbol{\alpha}` → 𝛂 works.

Scripts are left for the built-in (Unicode has no bold super/subscripts), so
`\mathbf{x}^2` → 𝐱² rather than a broken bold superscript.
