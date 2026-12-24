import { bullets, h3, p, todos } from '../blocks';
import type { DatabaseSpec, RowSpec, ViewSpec } from '../builder';
import { icons } from '../icons';

type Step = {
  name: string;
  team: string;
  days: number;
  people: string[];
  goal: string;
  checks: string[];
};

const model: Step = {
  name: 'Model',
  team: 'Assets',
  days: 8,
  people: ['priya', 'kit'],
  goal: 'Match the approved design. Keep the topology simple enough to rig.',
  checks: ['Compare with the design sheet', 'Clean up geometry', 'Check scale'],
};
const surfacing: Step = {
  name: 'Surfacing',
  team: 'Assets',
  days: 5,
  people: ['kit', 'priya'],
  goal: 'Painted look, no photo textures. Use the show palette.',
  checks: ['Turntable in day and night light', 'Texture sizes under the limit'],
};
const rig: Step = {
  name: 'Rig',
  team: 'Rigging',
  days: 6,
  people: ['diego', 'sam'],
  goal: 'Body and face controls that match the other rigs on the show.',
  checks: ['Range of motion test', 'Control names follow the guide'],
};
const rigTest: Step = {
  name: 'Rig test',
  team: 'Animation',
  days: 3,
  people: ['theo'],
  goal: 'A short walk and one line of dialogue to find problems early.',
  checks: ['Walk cycle', 'Head turn', 'Send notes to Rigging'],
};
const lookdev: Step = {
  name: 'Light setup',
  team: 'Lighting',
  days: 4,
  people: ['ines', 'noor'],
  goal: 'One day setup and one night setup that shots can start from.',
  checks: ['Day', 'Night', 'Put a character in for scale'],
};
const layout: Step = {
  name: 'Layout',
  team: 'Animation',
  days: 4,
  people: ['jonah', 'theo'],
  goal: 'Camera, staging and timing from the storyboard.',
  checks: ['Watch it cut in with the shots around it', 'Check frame range'],
};
const animation: Step = {
  name: 'Animation',
  team: 'Animation',
  days: 8,
  people: ['theo', 'jonah', 'leila'],
  goal: 'Show blocking first. No polish until blocking is approved.',
  checks: ['Blocking approved', 'Feet are not sliding', 'Final pass'],
};
const effects: Step = {
  name: 'FX',
  team: 'Lighting',
  days: 5,
  people: ['noor', 'ines'],
  goal: 'Water, smoke or wind as needed. Keep it behind the acting.',
  checks: ['Test at half resolution', 'Note the render time'],
};
const comp: Step = {
  name: 'Comp',
  team: 'Lighting',
  days: 4,
  people: ['ines'],
  goal: 'Final image. Match the color of the shots around it.',
  checks: ['Look at it in the edit', 'Export in delivery format'],
};

const work = {
  Character: [model, surfacing, rig, rigTest],
  Environment: [model, surfacing, lookdev],
  Shot: [layout, animation, effects, comp],
};

type Asset = [
  kind: keyof typeof work,
  name: string,
  /** The day its first step starts, counted from today. */
  start: number,
];

const assets: Record<string, Asset[]> = {
  ferry: [
    ['Character', 'Captain Odile', -48],
    ['Character', 'Pim the deckhand', -36],
    ['Character', 'Harbor gulls', -14],
    ['Environment', 'Ferry deck', -40],
    ['Environment', 'Fog bank', -9],
    ['Shot', 'SH010 Leaving the dock', -30],
    ['Shot', 'SH020 First passenger', -17],
    ['Shot', 'SH030 Into the fog', -6],
    ['Shot', 'SH040 Night crossing', 5],
  ],
  cloud: [
    ['Character', 'Wren', -33],
    ['Character', 'The torn cloud', -11],
    ['Environment', 'Rooftop workshop', -20],
    ['Environment', 'Storm front', 3],
    ['Shot', 'SH010 Opening the shutters', -13],
    ['Shot', 'SH020 First stitch', 2],
    ['Shot', 'SH030 The storm', 12],
  ],
  biscuit: [
    ['Character', 'Biscuit', -98],
    ['Environment', 'Living room', -92],
    ['Shot', 'SH010 Nap time', -80],
    ['Shot', 'SH020 The noise', -73],
    ['Shot', 'SH030 Standoff', -66],
  ],
};

const statusOn = (start: number, end: number) => {
  if (end < -4) return 'Done';
  if (end < 0) return 'In review';
  return start <= 0 ? 'In progress' : 'Not started';
};

const priorityOn = (end: number, status: string) => {
  if (status === 'Done') return 'Low';
  if (end <= 5) return 'High';
  return end <= 14 ? 'Medium' : 'Low';
};

const production = Object.entries(assets).flatMap(([project, list]) =>
  list.flatMap(([kind, name, first], position) => {
    let start = first;
    return work[kind].map((step, index): RowSpec => {
      const end = start + step.days;
      const held = project === 'cloud' && index === 1 && position === 5;
      const status = held ? 'On hold' : statusOn(start, end);
      const person = step.people[position % step.people.length]!;
      const done = status === 'Done' || status === 'In review';
      const stage = kind !== 'Shot' ? 'assets' : index < 2 ? 'rough' : 'final';
      const row: RowSpec = {
        key: `${project}-${position}-${index}`,
        name: `${name} - ${step.name}`,
        by: person,
        values: {
          Status: status,
          Assignee: [person],
          Priority: priorityOn(end, status),
          Type: kind,
          Project: [project],
          Milestone: [`${project}-${stage}`],
          Team: step.team,
          Start: start,
          Due: end,
          'Estimate (days)': step.days,
        },
        body: [
          p(step.goal),
          todos(...step.checks.map((check) => (done ? `x ${check}` : check))),
          ...(held
            ? [
                h3('Why this is on hold'),
                p('Waiting for the new storyboard for this scene.'),
              ]
            : []),
        ],
      };
      start = end + 1;
      return row;
    });
  })
);

type Other = [
  name: string,
  project: string,
  team: string,
  person: string,
  start: number,
  end: number,
  notes: string[],
];
const others: Other[] = [
  [
    'Book the screening room',
    'ferry',
    'Production',
    'elena',
    -3,
    2,
    ['Need the projector and seating for 8', 'Client joins on video'],
  ],
  [
    'Send the rough cut to the client',
    'ferry',
    'Production',
    'maya',
    -1,
    6,
    ['Watermark it', 'Include the list of temp sounds'],
  ],
  [
    'Record gull sounds',
    'ferry',
    'Production',
    'marcus',
    -8,
    -1,
    ['Got about 40 minutes at the harbor', 'Some wind noise, usable'],
  ],
  [
    'Find a composer',
    'cloud',
    'Production',
    'maya',
    -10,
    9,
    ['Three people on the shortlist', 'Ask for a short piano sketch'],
  ],
  [
    'Festival deadlines',
    'cloud',
    'Production',
    'elena',
    2,
    16,
    ['Check premiere rules', 'Entry fees are not in the budget yet'],
  ],
  [
    'Archive the Biscuit files',
    'biscuit',
    'Production',
    'marcus',
    -4,
    3,
    ['Final renders and rigs only', 'Delete caches after the copy is checked'],
  ],
  [
    'Render queue shows wrong time left',
    'pipeline',
    'Rigging',
    'sam',
    -5,
    1,
    ['Only happens with more than 200 frames'],
  ],
  [
    'Auto-rename for shot folders',
    'pipeline',
    'Rigging',
    'diego',
    1,
    11,
    ['Dry run first', 'Must handle SH010A style names'],
  ],
  [
    'Replace the old render machine',
    'pipeline',
    'Production',
    'marcus',
    3,
    20,
    ['Two quotes in, waiting for a third'],
  ],
  [
    'Update the new starter checklist',
    'pipeline',
    'Production',
    'elena',
    -2,
    7,
    ['Leila had no license on day one', 'Add the render queue login'],
  ],
];
const extra = others.map(
  ([name, project, team, person, start, end, notes], index): RowSpec => {
    const status = statusOn(start, end);
    return {
      key: `extra-${index}`,
      name,
      by: person,
      values: {
        Status: status,
        Assignee: [person],
        Priority: priorityOn(end, status),
        Type: 'Other',
        Project: [project],
        Team: team,
        Start: start,
        Due: end,
        'Estimate (days)': end - start,
      },
      body: [bullets(...notes)],
    };
  }
);

const open = { field: 'Status', operator: 'is_not_in', value: ['Done'] };
const teams = {
  Assets: 'pink',
  Rigging: 'orange',
  Animation: 'blue',
  Lighting: 'yellow',
  Production: 'gray',
};

export const tasks: DatabaseSpec = {
  key: 'tasks',
  name: 'Tasks',
  title: 'Task',
  icon: icons.pin,
  parent: 'home',
  fields: {
    Status: {
      type: 'select',
      options: {
        'Not started': 'gray',
        'In progress': 'blue',
        'In review': 'yellow',
        'On hold': 'orange',
        Done: 'green',
      },
    },
    Assignee: { type: 'collaborator' },
    Priority: {
      type: 'select',
      options: { High: 'red', Medium: 'yellow', Low: 'gray' },
    },
    Due: { type: 'date' },
    Start: { type: 'date' },
    Project: { type: 'relation', database: 'projects' },
    Milestone: { type: 'relation', database: 'milestones' },
    Team: { type: 'select', options: teams },
    Type: {
      type: 'select',
      options: {
        Character: 'pink',
        Environment: 'green',
        Shot: 'purple',
        Other: 'gray',
      },
    },
    'Estimate (days)': { type: 'number' },
  },
  views: [
    {
      name: 'My tasks',
      layout: 'list',
      show: ['Status', 'Priority', 'Due'],
      filters: [{ field: 'Assignee', operator: 'is_me' }, open],
      sorts: ['Due'],
    },
    {
      name: 'Due soon',
      layout: 'table',
      nameWidth: 300,
      show: ['Status', 'Assignee', 'Due', 'Project'],
      filters: [
        { field: 'Priority', operator: 'is_in', value: ['High'] },
        open,
      ],
      sorts: ['Due'],
    },
    {
      name: 'Board',
      layout: 'board',
      groupBy: 'Status',
      show: ['Assignee', 'Due'],
      filters: [open],
      sorts: ['Due'],
    },
    {
      name: 'Timeline',
      layout: 'table',
      nameWidth: 280,
      timeline: { start: 'Start', end: 'Due', scale: 'week' },
      filters: [open],
      sorts: ['Start'],
    },
    {
      name: 'Calendar',
      layout: 'calendar',
      groupBy: 'Due',
      show: ['Status', 'Assignee'],
    },
    { name: 'All', layout: 'table', nameWidth: 300, sorts: ['-Due'] },
    ...[...Object.keys(assets), 'pipeline'].map(
      (project): ViewSpec => ({
        name: `project:${project}`,
        label: 'This project',
        layout: 'table',
        inline: true,
        nameWidth: 280,
        timeline: { start: 'Start', end: 'Due', scale: 'week' },
        filters: [{ field: 'Project', operator: 'is_in', value: [project] }],
        sorts: ['Start'],
      })
    ),
    ...Object.keys(teams).map(
      (team): ViewSpec => ({
        name: `team:${team}`,
        label: 'This team',
        layout: 'table',
        inline: true,
        nameWidth: 300,
        show: ['Status', 'Assignee', 'Due', 'Project'],
        filters: [{ field: 'Team', operator: 'is_in', value: [team] }, open],
        sorts: ['Due'],
      })
    ),
  ],
  rows: [...production, ...extra],
};
