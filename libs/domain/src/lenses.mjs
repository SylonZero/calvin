/**
 * Review lenses: named ways of looking at a spec or plan. Each lens is built
 * from a published, attributed source and pinned to a commit; Calvin never
 * speaks as the person, it asks the lens's questions and names the source.
 */
export const LENSES = [
  {
    id: 'kent-beck',
    name: "Kent Beck's lens",
    author: 'Kent Beck',
    source: 'https://github.com/KentBeck/BPlusTree3',
    license: 'MIT',
    pin: 'pinned commit recorded in the lens manifest',
    questions: [
      'What is the simplest thing that could possibly work here?',
      'What would make this change easy, and then make the easy change?',
      'Which part of this is over-engineered for what we know today?',
    ],
  },
  {
    id: 'addy-osmani',
    name: "Addy Osmani's lens",
    author: 'Addy Osmani',
    source: 'https://github.com/addyosmani/agent-skills',
    license: 'MIT',
    pin: 'pinned commit recorded in the lens manifest',
    questions: [
      'Does the plan define clear, verifiable steps for an agent to follow?',
      'Are the boundaries between components explicit enough to test?',
      'What could go wrong at the edges, and is there a check for it?',
    ],
  },
  {
    id: 'matt-pocock',
    name: "Matt Pocock's lens",
    author: 'Matt Pocock',
    source: 'https://github.com/mattpocock/skills',
    license: 'MIT',
    pin: 'pinned commit recorded in the lens manifest',
    questions: [
      'Are the types and contracts strong enough to catch mistakes early?',
      'Is the public interface small and hard to misuse?',
      'What example would prove the design works end to end?',
    ],
  },
  {
    id: 'jesse-vincent',
    name: "Jesse Vincent's lens",
    author: 'Jesse Vincent',
    source: 'https://github.com/obra/superpowers',
    license: 'MIT',
    pin: 'pinned commit recorded in the lens manifest',
    questions: [
      'What is the smallest useful slice we can build and verify first?',
      'How will we know it is done — what evidence will we look at?',
      'What should be written down so the next person does not rediscover it?',
    ],
  },
  {
    id: 'karpathy-inspired',
    name: 'Karpathy-inspired lens',
    author: 'Forrest Chang (Karpathy-inspired guidelines)',
    source: 'https://github.com/forrestchang/andrej-karpathy-skills',
    license: 'Unclear — link only until the license is confirmed',
    pin: 'linked, not bundled',
    questions: [
      'What does the simplest mental model of this system look like?',
      'Where are the sharp edges the code does not make obvious?',
      'What would a careful engineer check first when it breaks?',
    ],
  },
]

export function findLens(query) {
  const q = String(query || '').toLowerCase()
  if (!q) return null
  return (
    LENSES.find((l) => q.includes(l.id) || q.includes(l.author.toLowerCase()) || q.includes(l.name.toLowerCase().replace("'s lens", ''))) ||
    LENSES.find((l) => q.includes('karpathy') && l.id === 'karpathy-inspired') ||
    null
  )
}
