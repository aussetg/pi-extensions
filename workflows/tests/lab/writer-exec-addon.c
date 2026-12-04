/* Read-only post-exec diagnostics for the lab fixture. */
#include <node/node_api.h>
#include <sys/prctl.h>
static napi_value inspect(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value value;
  napi_create_int32(env, prctl(PR_GET_DUMPABLE), &value);
  return value;
}
NAPI_MODULE_INIT() {
  napi_value function;
  napi_create_function(env, "dumpable", NAPI_AUTO_LENGTH, inspect, NULL, &function);
  napi_set_named_property(env, exports, "dumpable", function);
  return exports;
}
