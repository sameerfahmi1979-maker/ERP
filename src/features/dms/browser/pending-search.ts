// Share in-flight work across filter changes. Completed rows, snippets and
// failures may no longer reflect current authority, even for the same query.
export function reusePendingSearch<T>(
  requests: Map<string, Promise<T>>, key: string, start: () => Promise<T>,
): Promise<T> {
  const existing = requests.get(key);
  if (existing) return existing;
  const request = start();
  requests.set(key, request);
  const release = () => {
    if (requests.get(key) === request) requests.delete(key);
  };
  void request.then(release, release);
  return request;
}
