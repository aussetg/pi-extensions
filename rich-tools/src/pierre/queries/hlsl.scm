; HLSL on top of the tree-sitter-c and tree-sitter-cpp highlight queries.

[
  "in" "out" "inout" "uniform" "shared" "groupshared" "precise"
  "globallycoherent" "row_major" "column_major" "snorm" "unorm"
  "linear" "centroid" "nointerpolation" "noperspective" "sample"
  "point" "line" "lineadj" "triangle" "triangleadj"
  "cbuffer" "discard" "import" "export" "module"
] @keyword

; `: SV_Target`, `: TEXCOORD0`, `: register(b0)`
(semantics (identifier) @constant.builtin)
(semantics (call_expression function: (identifier) @keyword))
; Struct member semantics parse as bit-field widths.
(bitfield_clause (identifier) @constant.builtin)

(cbuffer_specifier name: (_) @type)
