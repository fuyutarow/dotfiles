// The types of house-plugin.js, which is JavaScript because it is copied into other repositories.
type Rule = {
  meta: { docs: { refuses: string[] } };
  create: (context: {
    report: (found: { node: unknown; messageId: string }) => void;
  }) => Record<string, (node: unknown) => void>;
};
export declare const ban: (message: string, ...selectors: string[]) => Rule;
declare const plugin: { meta: { name: string }; rules: Record<string, Rule> };
export default plugin;
