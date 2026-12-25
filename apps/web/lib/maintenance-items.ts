/** A tool, supply or part in words: "lint-free-cloth" is the schedule's id for a lint-free cloth. */
export function spellItem(id: string): string {
  return id
    .replace(/-/g, ' ')
    .replace(/^(lint free|heat resistant)/, (words) => words.replace(' ', '-'))
}
