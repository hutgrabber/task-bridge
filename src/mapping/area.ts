/** Section 8.2: task area → Things area title. */
import type { Area, Task } from "../db/schema";

/** Things area titles (section 7.1). Must match what Sparsh creates in Things exactly. */
export const THINGS_AREA_TITLES: Readonly<Record<Area, string>> = {
  work: "Work",
  mentoring: "Mentoring",
  bills: "Bills",
  home: "Home",
  shopping: "Shopping",
  travel: "Travel",
  blog: "Blog",
  learning: "Learning",
  personal: "Personal",
};

/** Area title, or `Work` for an area-less work-account task, else null. */
export function mapArea(task: Pick<Task, "area" | "account">): string | null {
  if (task.area !== null) return THINGS_AREA_TITLES[task.area];
  return task.account === "work" ? THINGS_AREA_TITLES.work : null;
}
