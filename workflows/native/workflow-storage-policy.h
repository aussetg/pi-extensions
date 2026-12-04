#ifndef PI_WORKFLOW_STORAGE_POLICY_H
#define PI_WORKFLOW_STORAGE_POLICY_H

#include <errno.h>
#include <openssl/evp.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#ifndef WORKFLOW_STORAGE_POLICY_HASH
#define WORKFLOW_STORAGE_POLICY_HASH \
	"sha256:f1d05c42d1434f9c20eeaecd0f588aa6d69255ba08bc6448e5d13f7e3744fc60"
#endif

#ifndef WORKFLOW_RUN_QUOTA_MAXIMUM_EXCLUSIVE
#define WORKFLOW_RUN_QUOTA_MAXIMUM_EXCLUSIVE UINT64_C(4294967296)
#endif

/* Inventory bounds shared by clean import and the immutable tree walk. The
 * build passes WORKFLOW_STORAGE_POLICY.inventory; these are its values. */
#ifndef WORKFLOW_INVENTORY_MAXIMUM_ENTRIES
#define WORKFLOW_INVENTORY_MAXIMUM_ENTRIES 100000
#endif
#ifndef WORKFLOW_INVENTORY_MAXIMUM_AGGREGATE_BYTES
#define WORKFLOW_INVENTORY_MAXIMUM_AGGREGATE_BYTES UINT64_C(4294967296)
#endif
#ifndef WORKFLOW_INVENTORY_MAXIMUM_FILE_BYTES
#define WORKFLOW_INVENTORY_MAXIMUM_FILE_BYTES UINT64_C(536870912)
#endif
#ifndef WORKFLOW_INVENTORY_MAXIMUM_DEPTH
#define WORKFLOW_INVENTORY_MAXIMUM_DEPTH 128
#endif

#define WORKFLOW_RUN_ID_BYTES 37U

static bool workflow_valid_run_id(const char *value)
{
	if (strlen(value) != WORKFLOW_RUN_ID_BYTES ||
	    memcmp(value, "flow_", 5) != 0)
		return false;
	for (size_t index = 5; index < WORKFLOW_RUN_ID_BYTES; index++)
		if (!((value[index] >= '0' && value[index] <= '9') ||
		      (value[index] >= 'a' && value[index] <= 'f')))
			return false;
	return true;
}

static int workflow_hash_bytes(
	EVP_MD_CTX *context, const void *bytes, size_t length)
{
	return EVP_DigestUpdate(context, bytes, length) == 1 ? 0 : EIO;
}

static int workflow_run_qgroup_id(
	const char *run_id, const char *filesystem_uuid, uint64_t *output)
{
	if (!workflow_valid_run_id(run_id) ||
	    strlen(filesystem_uuid) != 36)
		return EINVAL;
	static const char domain[] = "pi-workflow-run-qgroup-v1";
	static const char policy[] = WORKFLOW_STORAGE_POLICY_HASH;
	static const uint8_t zero = 0;
	uint8_t digest[EVP_MAX_MD_SIZE];
	unsigned int digest_length = 0;
	EVP_MD_CTX *context = EVP_MD_CTX_new();
	if (context == NULL)
		return ENOMEM;
	int error = EVP_DigestInit_ex(context, EVP_sha256(), NULL) == 1
		? 0 : EIO;
	if (!error)
		error = workflow_hash_bytes(
			context, domain, sizeof(domain));
	if (!error)
		error = workflow_hash_bytes(
			context, run_id, WORKFLOW_RUN_ID_BYTES);
	if (!error)
		error = workflow_hash_bytes(context, &zero, 1);
	if (!error)
		error = workflow_hash_bytes(
			context, filesystem_uuid, 36);
	if (!error)
		error = workflow_hash_bytes(context, &zero, 1);
	if (!error)
		error = workflow_hash_bytes(
			context, policy, sizeof(policy) - 1);
	if (!error &&
	    EVP_DigestFinal_ex(
		    context, digest, &digest_length) != 1)
		error = EIO;
	EVP_MD_CTX_free(context);
	if (error)
		return error;
	if (digest_length != 32)
		return EIO;
	uint64_t low = 0;
	for (size_t index = 0; index < 6; index++)
		low = (low << 8) | digest[index];
	if (low == 0)
		low = 1;
	*output = (UINT64_C(1) << 48) | low;
	return 0;
}

#endif
