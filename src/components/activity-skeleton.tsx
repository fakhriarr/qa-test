import { Loading, Skeleton } from "@/components/affect/skeleton";

/** Placeholder rows shaped like DashboardActivityTable. */
export default function ActivitySkeleton({ label }: { label: string }) {
  return (
    <Loading label={label} className="flex flex-col">
      {[0, 1, 2, 3].map(index => (
        <div key={index} className="flex items-center gap-[12px] px-[16px] py-[14px]">
          <Skeleton width={34} height={34} radius={7} />
          <div className="flex flex-col gap-[8px] flex-1 min-w-0">
            <Skeleton width="42%" />
            <Skeleton width="26%" height={10} />
          </div>
          <Skeleton width={72} height={20} />
        </div>
      ))}
    </Loading>
  );
}
