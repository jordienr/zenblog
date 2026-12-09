import { useUser } from "@/utils/supabase/browser";
import { useQuery } from "@tanstack/react-query";
import { API } from "app/utils/api-client";
import Link from "next/link";

export function MediaStorageNotice() {
  const user = useUser();
  const usage = useQuery({
    queryKey: ["media-storage", user?.id],
    enabled: !!user,
    queryFn: async () => {
      const res = await API().v2.media.storage.$get();
      if (!res.ok) throw new Error("Could not check media storage");
      return (await res.json()) as {
        usedBytes: number;
        limitBytes: number | null;
      };
    },
  }).data;
  if (!usage?.limitBytes || usage.usedBytes < usage.limitBytes * 0.9)
    return null;
  const full = usage.usedBytes >= usage.limitBytes;
  const remaining = Math.floor(
    (usage.limitBytes - usage.usedBytes) / 1_000_000
  );
  return (
    <p
      role="status"
      className="my-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-950"
    >
      {full
        ? "Your Free account has reached its 800 MB media limit."
        : `Your Free account has ${
            remaining < 1 ? "less than 1" : remaining
          } MB left out of 800 MB.`}{" "}
      <Link
        href="/account"
        className="font-semibold underline"
        target="_blank"
        rel="noopener noreferrer"
      >
        Upgrade to Pro
      </Link>
      {full ? " to upload more." : " for more storage."}
    </p>
  );
}
