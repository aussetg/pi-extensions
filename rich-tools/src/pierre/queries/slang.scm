; Slang on top of the C, C++ and HLSL highlight queries.

[
  "let" "var" "interface" "extension" "associatedtype" "property"
  "get" "set" "where" "as" "is" "dyn" "some"
  "__init" "__subscript" "__exported"
] @keyword

"This" @type.builtin

(property_declaration (identifier) @property)
(associatedtype_declaration (type_identifier) @type)
