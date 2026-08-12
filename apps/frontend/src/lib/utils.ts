import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/**
 * Builds a Tailwind class string from conditional parts.
 *
 * `clsx` flattens arrays, objects and falsy values into one string, then
 * `twMerge` resolves conflicts by keeping the last one — so `cn("p-2", "p-4")`
 * yields "p-4" instead of both classes fighting. Used throughout the UI
 * components for variant styling.
 */
export function cn(...inputs: ClassValue[]) {
    return twMerge(clsx(inputs));
}
