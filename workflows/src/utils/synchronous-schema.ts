import type { Ajv, ValidateFunction } from "ajv";
import type { JsonSchema } from "../types.js";

/** Every workflow validator is consumed synchronously. A truthy Promise is
 * never validation success; refuse async schemas before invoking them. */
export function compileSynchronousSchema(ajv: Ajv, schema: JsonSchema): ValidateFunction {
  const validate = ajv.compile(schema);
  if ("$async" in validate && validate.$async) throw new TypeError("Asynchronous workflow schemas are unsupported");
  return validate;
}
