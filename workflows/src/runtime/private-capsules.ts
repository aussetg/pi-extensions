/** Names only: root copies bounded opaque resources, never loads extensions. */
export function privateCapsuleIds(names: string[]): string[] {
  if (names.length < 1 || names.length > 64 || new Set(names).size !== names.length
    || names.some(name => !/^capsule_[a-f0-9]{32}$/u.test(name))) {
    throw new Error("Private intake requires bounded model-only capsules");
  }
  return [...names].sort();
}

export function privateCapsuleFiles(names: string[]): string[] {
  return privateCapsuleIds(names).flatMap(id =>
    ["manifest.json", "models.json"].map(file => `capsules/${id}/${file}`));
}
