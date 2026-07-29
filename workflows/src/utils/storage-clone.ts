import fs from "node:fs";

/** Require a reflink for durable storage. */
export async function cloneStorageFile(
  source: string,
  destination: string,
): Promise<void> {
  await fs.promises.copyFile(
    source,
    destination,
    fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE,
  );
}
