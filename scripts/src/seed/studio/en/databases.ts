import {
  bullets,
  callout,
  code,
  h2,
  h3,
  linkedView,
  p,
  steps,
  todos,
  type BlockSpec,
} from '../blocks';
import type { DatabaseSpec, RowSpec, ViewSpec } from '../builder';
import { icons } from '../icons';
import { people as accounts } from './people';
import { tasks } from './tasks';

const projects: DatabaseSpec = {
  key: 'projects',
  name: 'Projects',
  title: 'Project',
  icon: icons.clapper,
  parent: 'home',
  fields: {
    Status: {
      type: 'select',
      options: {
        Planning: 'gray',
        'In production': 'blue',
        Delivered: 'green',
      },
    },
    Format: {
      type: 'select',
      options: { Series: 'purple', Short: 'orange', Internal: 'gray' },
    },
    Lead: { type: 'collaborator' },
    Start: { type: 'date' },
    Delivery: { type: 'date' },
    'Progress (%)': { type: 'number' },
  },
  views: [
    {
      name: 'Active',
      layout: 'gallery',
      show: ['Status', 'Format', 'Lead', 'Delivery'],
      filters: [
        { field: 'Status', operator: 'is_not_in', value: ['Delivered'] },
      ],
      sorts: ['Delivery'],
    },
    {
      name: 'Year plan',
      layout: 'table',
      timeline: { start: 'Start', end: 'Delivery', scale: 'month' },
      sorts: ['Start'],
    },
    { name: 'All', layout: 'table', nameWidth: 220, sorts: ['-Start'] },
  ],
  rows: (
    [
      {
        key: 'ferry',
        name: 'Ferry No. 9',
        values: ['In production', 'Series', 'maya', -60, 75, 55],
        about:
          'Six short episodes about a night ferry and the people who miss the last one.',
        goals: [
          'Finish episode 1 before we start on the others',
          'Fog is part of the set, not an effect on top',
          'No dialogue in the first minute',
        ],
      },
      {
        key: 'cloud',
        name: 'The Cloud Mender',
        values: ['In production', 'Short', 'theo', -40, 130, 25],
        about:
          'Our own short. Wren repairs clouds on a rooftop, badly at first.',
        goals: [
          'Eight minutes at most',
          'Ready for the autumn festivals',
          'Everybody at the studio gets to work on one shot',
        ],
      },
      {
        key: 'pipeline',
        name: 'Pipeline 2.0',
        values: ['In production', 'Internal', 'diego', -90, 180, 45],
        about: 'Fewer manual steps between a finished shot and the edit.',
        goals: [
          'Publish a shot in one click',
          'A new starter can render on day one',
        ],
      },
      {
        key: 'biscuit',
        name: 'Biscuit vs. the Vacuum',
        values: ['Delivered', 'Short', 'jonah', -110, -35, 100],
        about: 'A 90-second film about a dog, a vacuum cleaner and pride.',
        goals: ['One room, one dog', 'Delivered on time (just)'],
      },
    ] as const
  ).map(({ key, name, values, about, goals }): RowSpec => {
    const [status, format, lead, start, delivery, progress] = values;
    return {
      key,
      name,
      by: lead,
      values: {
        Status: status,
        Format: format,
        Lead: [lead],
        Start: start,
        Delivery: delivery,
        'Progress (%)': progress,
      },
      body: [
        p(about),
        h2('Goals'),
        bullets(...goals),
        h2('Milestones'),
        linkedView('milestones', `project:${key}`),
        h2('Tasks'),
        linkedView('tasks', `project:${key}`),
      ],
    };
  }),
};

const milestones: DatabaseSpec = {
  key: 'milestones',
  name: 'Milestones',
  title: 'Milestone',
  icon: icons.rocket,
  parent: 'home',
  fields: {
    Status: {
      type: 'select',
      options: {
        Upcoming: 'gray',
        'On track': 'blue',
        'At risk': 'red',
        Done: 'green',
      },
    },
    Project: { type: 'relation', database: 'projects' },
    Owner: { type: 'collaborator' },
    Date: { type: 'date' },
  },
  views: [
    {
      name: 'Next',
      layout: 'table',
      nameWidth: 260,
      filters: [{ field: 'Status', operator: 'is_not_in', value: ['Done'] }],
      sorts: ['Date'],
    },
    { name: 'By status', layout: 'board', groupBy: 'Status', show: ['Date'] },
    ...['ferry', 'cloud', 'pipeline', 'biscuit'].map(
      (project): ViewSpec => ({
        name: `project:${project}`,
        label: 'This project',
        layout: 'table',
        inline: true,
        nameWidth: 260,
        show: ['Status', 'Owner', 'Date'],
        filters: [{ field: 'Project', operator: 'is_in', value: [project] }],
        sorts: ['Date'],
      })
    ),
  ],
  rows: (
    [
      ['ferry', 'assets', 'Episode 1: assets ready', 'On track', 'priya', 12],
      ['ferry', 'rough', 'Episode 1: rough cut', 'At risk', 'theo', 20],
      ['ferry', 'final', 'Episode 1: final delivery', 'Upcoming', 'maya', 75],
      ['cloud', 'assets', 'Characters and rooftop', 'On track', 'priya', 21],
      [
        'cloud',
        'rough',
        'Story locked, rough animation',
        'Upcoming',
        'jonah',
        45,
      ],
      ['cloud', 'final', 'Festival copy', 'Upcoming', 'maya', 130],
      ['biscuit', 'assets', 'Dog and living room', 'Done', 'priya', -76],
      ['biscuit', 'rough', 'Rough cut', 'Done', 'theo', -58],
      ['biscuit', 'final', 'Delivery', 'Done', 'jonah', -35],
      ['pipeline', 'publish', 'One-click publish', 'On track', 'diego', 40],
      [
        'pipeline',
        'render',
        'New render machine running',
        'Upcoming',
        'marcus',
        65,
      ],
    ] as const
  ).map(
    ([project, stage, name, status, owner, date]): RowSpec => ({
      key: `${project}-${stage}`,
      name,
      by: owner,
      values: {
        Status: status,
        Project: [project],
        Owner: [owner],
        Date: date,
      },
      ...(status === 'At risk' && {
        body: [
          p(
            'Two shots are waiting for the fog test. If it slips past this week we show SH030 without fog.'
          ),
        ],
      }),
    })
  ),
};

/** Role, team, time zone or place, and a line about themselves. */
const about: Record<string, [string, string, string, string]> = {
  maya: [
    'Producer',
    'Production',
    'Studio',
    'Ask me about schedules and money.',
  ],
  theo: [
    'Animation lead',
    'Animation',
    'Studio',
    'Will act out your shot if you ask.',
  ],
  priya: ['Asset lead', 'Assets', 'Studio', 'Has opinions about boats now.'],
  diego: ['Rigging lead', 'Rigging', 'Remote', 'Mornings are best for calls.'],
  ines: ['Lighting lead', 'Lighting', 'Studio', 'Collects photos of fog.'],
  jonah: ['Animator', 'Animation', 'Remote', 'Owner of the real Biscuit.'],
  leila: ['Animator', 'Animation', 'Studio', 'Started last month. Say hi!'],
  sam: [
    'Tools developer',
    'Rigging',
    'Remote',
    'Please send me the error text.',
  ],
  noor: ['FX artist', 'Lighting', 'Studio', 'Smoke, water, sourdough.'],
  marcus: [
    'IT and sound',
    'Production',
    'Studio',
    'Have you tried logging out?',
  ],
  elena: ['Coordinator', 'Production', 'Studio', 'Keeps the calendar honest.'],
  kit: ['Modeler', 'Assets', 'Studio', 'Building a very small boat at home.'],
};
const teams = {
  Assets: 'pink',
  Rigging: 'orange',
  Animation: 'blue',
  Lighting: 'yellow',
  Production: 'gray',
};
const people: DatabaseSpec = {
  key: 'people',
  name: 'People',
  title: 'Name',
  icon: icons.people,
  parent: 'home',
  fields: {
    Account: { type: 'collaborator' },
    Role: { type: 'text' },
    Team: { type: 'select', options: teams },
    'Works from': {
      type: 'select',
      options: { Studio: 'green', Remote: 'purple' },
    },
    About: { type: 'text' },
  },
  views: [
    {
      name: 'By team',
      layout: 'board',
      groupBy: 'Team',
      show: ['Role', 'Works from'],
    },
    { name: 'Everyone', layout: 'table', sorts: ['name'] },
    ...Object.keys(teams).map(
      (team): ViewSpec => ({
        name: `team:${team}`,
        label: 'This team',
        layout: 'gallery',
        inline: true,
        show: ['Role', 'Works from', 'About'],
        filters: [{ field: 'Team', operator: 'is_in', value: [team] }],
        sorts: ['name'],
      })
    ),
  ],
  rows: accounts.map(({ key, name }): RowSpec => {
    const [role, team, place, line] = about[key]!;
    return {
      key,
      name,
      by: key,
      values: {
        Account: [key],
        Role: role,
        Team: team,
        'Works from': place,
        About: line,
      },
    };
  }),
};

const events: DatabaseSpec = {
  key: 'events',
  name: 'Calendar',
  title: 'Event',
  icon: icons.calendar,
  parent: 'home',
  fields: {
    Date: { type: 'date' },
    Type: {
      type: 'select',
      options: {
        Client: 'red',
        Review: 'blue',
        'Time off': 'gray',
        Social: 'pink',
      },
    },
    Who: { type: 'collaborator' },
  },
  views: [
    {
      name: 'Upcoming',
      layout: 'list',
      show: ['Date', 'Type', 'Who'],
      filters: [{ field: 'Date', operator: 'is_on_or_after', value: 0 }],
      sorts: ['Date'],
    },
    { name: 'Month', layout: 'calendar', groupBy: 'Date', show: ['Type'] },
    { name: 'All', layout: 'table', nameWidth: 260, sorts: ['-Date'] },
  ],
  rows: (
    [
      [
        'Ferry No. 9: client screening',
        6,
        'Client',
        ['maya', 'theo'],
        'Screening room, 15:00. Client joins on video. Bring the list of temp sounds.',
      ],
      [
        'Ferry No. 9: client call',
        -7,
        'Client',
        ['maya'],
        'They liked the captain. They asked if the gulls could be "less judgmental".',
      ],
      [
        'Assets review: The Cloud Mender',
        2,
        'Review',
        ['priya', 'theo'],
        'Wren turntable and the rooftop.',
      ],
      [
        'Lighting review',
        9,
        'Review',
        ['ines', 'noor'],
        'Day and night side by side.',
      ],
      ['Leila out', 4, 'Time off', ['leila'], ''],
      [
        'Marcus out',
        14,
        'Time off',
        ['marcus'],
        'Diego has the server password.',
      ],
      ['Sam at a conference', -3, 'Time off', ['sam'], ''],
      ['Studio lunch', 1, 'Social', ['elena'], 'Tell Elena about allergies.'],
      [
        'Film night',
        11,
        'Social',
        ['jonah'],
        'Jonah picks. No dog films (vote was 9 to 3).',
      ],
      [
        'Life drawing',
        16,
        'Social',
        ['kit'],
        'Pencils are in the meeting room.',
      ],
      ['Life drawing', -12, 'Social', ['kit'], ''],
    ] as const
  ).map(
    ([name, day, type, who, note], index): RowSpec => ({
      key: `event-${index}`,
      name,
      by: who[0],
      values: { Date: day, Type: type, Who: [...who] },
      ...(note && { body: [p(note)] }),
    })
  ),
};

type Meeting = [
  name: string,
  type: string,
  day: number,
  people: string[],
  notes: string[],
  actions: string[],
];
const leads = ['maya', 'theo', 'priya', 'diego', 'ines'];
const meetingRows: Meeting[] = [
  [
    'Weekly sync',
    'Weekly sync',
    -2,
    leads,
    [
      'Ferry: rough cut is the risk. Fog test decides it.',
      'Cloud Mender: Wren is approved. The torn cloud needs a second pass.',
      'Leila is settling in. Jonah is her buddy.',
    ],
    ['x Move the fog test up (Noor)', 'Ask the client about sound (Maya)'],
  ],
  [
    'Weekly sync',
    'Weekly sync',
    -9,
    leads,
    [
      'Render queue was full two nights in a row.',
      'We drop the second gull variant for now.',
    ],
    ['x Quotes for a new render machine (Marcus)', 'x Clean old caches (Sam)'],
  ],
  [
    'Weekly sync',
    'Weekly sync',
    -16,
    leads,
    ['Short one. Half the studio had a cold.'],
    ['x Move the screening by a week (Elena)'],
  ],
  [
    'Biscuit: looking back',
    'Retro',
    -28,
    ['jonah', 'theo', 'ines', 'maya'],
    [
      'Went well: one small set, early blocking, short notes.',
      'Did not go well: three versions of the final sound mix.',
      'Next time: pick one person who signs off the sound.',
    ],
    ['x Write down the sign-off rule (Maya)', 'Archive the files (Marcus)'],
  ],
  [
    'Ferry No. 9: kick-off for episode 2',
    'Project',
    -5,
    ['maya', 'theo', 'priya'],
    [
      'Same ferry, new passengers. Two new characters at most.',
      'Story: a man tries to bring a piano on board.',
    ],
    ['Piano reference (Kit)', 'First storyboard (Theo)'],
  ],
  [
    'Publish tool: what do people need?',
    'Project',
    -11,
    ['diego', 'sam', 'leila', 'noor'],
    [
      'Everybody copies the shot number by hand. Most mistakes start there.',
      'FX needs to publish caches too, not only scenes.',
    ],
    ['x Collect error messages (Sam)', 'Small prototype (Diego)'],
  ],
];
const meetings: DatabaseSpec = {
  key: 'meetings',
  name: 'Meeting notes',
  title: 'Meeting',
  icon: icons.notepad,
  parent: 'home',
  fields: {
    Date: { type: 'date' },
    Type: {
      type: 'select',
      options: { 'Weekly sync': 'blue', Project: 'purple', Retro: 'orange' },
    },
    Attendees: { type: 'collaborator' },
  },
  views: [
    { name: 'Latest', layout: 'table', nameWidth: 300, sorts: ['-Date'] },
    {
      name: 'Weekly sync',
      layout: 'list',
      show: ['Date', 'Attendees'],
      filters: [{ field: 'Type', operator: 'is_in', value: ['Weekly sync'] }],
      sorts: ['-Date'],
    },
  ],
  rows: meetingRows.map(
    ([name, type, day, attendees, notes, actions], index): RowSpec => ({
      key: `meeting-${index}`,
      name,
      by: attendees[0],
      values: { Date: day, Type: type, Attendees: attendees },
      body: [
        h3('Notes'),
        bullets(...notes),
        h3('Action items'),
        todos(...actions),
      ],
    })
  ),
};

const decisions: DatabaseSpec = {
  key: 'decisions',
  name: 'Decisions',
  title: 'Decision',
  icon: icons.handshake,
  parent: 'home',
  fields: {
    Date: { type: 'date' },
    Status: {
      type: 'select',
      options: { Proposed: 'yellow', Decided: 'green', Replaced: 'gray' },
    },
    'Decided by': { type: 'collaborator' },
    Project: { type: 'relation', database: 'projects' },
  },
  views: [
    { name: 'Latest', layout: 'table', nameWidth: 320, sorts: ['-Date'] },
    { name: 'By status', layout: 'board', groupBy: 'Status', show: ['Date'] },
  ],
  rows: (
    [
      [
        'Fog is rendered with the set, not added in comp',
        -13,
        'Decided',
        'ines',
        'ferry',
        'Adding it later looked flat, and every shot needed fixing by hand.',
        'Renders take about a third longer.',
      ],
      [
        'One person signs off the sound',
        -26,
        'Decided',
        'maya',
        'biscuit',
        'We made three final mixes for Biscuit because nobody knew who had the last word.',
        'It is the project lead unless the project page says otherwise.',
      ],
      [
        'Shot numbers go up in tens',
        -80,
        'Decided',
        'theo',
        'pipeline',
        'We had to rename 14 shots when one was added in the middle.',
        'Old shows keep their numbers.',
      ],
      [
        'Buy a render machine instead of renting',
        -1,
        'Proposed',
        'marcus',
        'pipeline',
        'We have been over the queue limit for six weeks.',
        'Waiting for the third quote.',
      ],
      [
        'Reviews twice a week',
        -75,
        'Replaced',
        'theo',
        'pipeline',
        'Tried it for a month. Notes came too late.',
        'Now every day at 14:00.',
      ],
    ] as const
  ).map(
    ([name, day, status, by, project, why, then], index): RowSpec => ({
      key: `decision-${index}`,
      name,
      by,
      values: {
        Date: day,
        Status: status,
        'Decided by': [by],
        Project: [project],
      },
      body: [h3('Why'), p(why), h3('What it means'), p(then)],
    })
  ),
};

type Doc = [
  name: string,
  topic: string,
  author: string,
  updated: number,
  body: BlockSpec[],
];
const docRows: Doc[] = [
  [
    'Publish a shot',
    'How-to',
    'sam',
    -6,
    [
      steps(
        'Save the scene.',
        'Run the scene check and fix anything red.',
        'Press Publish and write one line about what changed.',
        'Move the task to In review.'
      ),
      callout('💡', 'blue', p('Yellow warnings are fine. Red ones are not.')),
    ],
  ],
  [
    'Render overnight',
    'How-to',
    'ines',
    -20,
    [
      steps(
        'Render one frame from the start, middle and end first.',
        'Check the memory use. Over 48 GB will not run.',
        'Send it to the queue before 19:00.'
      ),
      p('Failed frames go back to the queue once. After that, ask Sam.'),
    ],
  ],
  [
    'Scene check: what the errors mean',
    'How-to',
    'sam',
    -15,
    [
      code(
        'plaintext',
        'E01  Texture path is on your own disk\nE02  Rig version is older than the published one\nE03  Frame range does not match the edit'
      ),
      p(
        'E03 is nearly always the edit being newer than your scene. Reload it.'
      ),
    ],
  ],
  [
    'Naming guide',
    'Reference',
    'diego',
    -34,
    [
      bullets(
        'Lower case for assets, SH + number for shots.',
        'No spaces, no "final", no "final2".',
        'Left and right are the character’s left and right.'
      ),
    ],
  ],
  [
    'Words we use',
    'Reference',
    'elena',
    -40,
    [
      bullets(
        'Blocking: the key poses only, to agree on the acting.',
        'Turntable: an asset spinning once, for review.',
        'Comp: putting all the layers together into the final image.',
        'Temp: a placeholder. Everybody forgets to replace it.'
      ),
    ],
  ],
  [
    'Fog tests',
    'Notes',
    'noor',
    -4,
    [
      p('What I have tried for SH030 so far.'),
      bullets(
        'Thick fog: looks great, you cannot see the ferry.',
        'Thin fog: you can see everything, looks like dust.',
        'Thin fog + one lamp behind the ferry: this is the one, I think'
      ),
      todos('x Half resolution', 'Full resolution, 3 frames', 'show Ines'),
    ],
  ],
  [
    'Films worth watching for water',
    'Notes',
    'theo',
    -50,
    [p('Add yours. Say which scene, please, not only the title.')],
  ],
];
const docs: DatabaseSpec = {
  key: 'docs',
  name: 'Wiki',
  title: 'Page',
  icon: icons.books,
  parent: 'home',
  fields: {
    Topic: {
      type: 'select',
      options: { 'How-to': 'blue', Reference: 'green', Notes: 'yellow' },
    },
    Author: { type: 'collaborator' },
    'Last checked': { type: 'date' },
  },
  views: [
    { name: 'By topic', layout: 'board', groupBy: 'Topic', show: ['Author'] },
    { name: 'All', layout: 'table', nameWidth: 280, sorts: ['name'] },
  ],
  rows: docRows.map(
    ([name, topic, author, updated, body], index): RowSpec => ({
      key: `doc-${index}`,
      name,
      by: author,
      values: { Topic: topic, Author: [author], 'Last checked': updated },
      body,
    })
  ),
};

const tools: DatabaseSpec = {
  key: 'tools',
  name: 'Tools',
  title: 'Tool',
  icon: icons.wrench,
  parent: 'pipeline-page',
  fields: {
    'What it does': { type: 'text' },
    Status: {
      type: 'select',
      options: { Ready: 'green', Testing: 'yellow', Idea: 'gray' },
    },
    Owner: { type: 'collaborator' },
  },
  views: [
    { name: 'All', layout: 'table', nameWidth: 180, sorts: ['Status'] },
    { name: 'Board', layout: 'board', groupBy: 'Status', show: ['Owner'] },
  ],
  rows: (
    [
      [
        'Scene check',
        'Finds missing textures and wrong frame ranges',
        'Ready',
        'sam',
      ],
      [
        'Publish',
        'Saves a new version and tells the next team',
        'Testing',
        'diego',
      ],
      ['Queue watcher', 'Messages you when a render fails', 'Ready', 'sam'],
      [
        'Shot renamer',
        'Renames a shot and everything inside it',
        'Testing',
        'diego',
      ],
      ['Turntable', 'Renders an asset in day and night light', 'Ready', 'kit'],
      ['Gull placer', 'Puts gulls on railings', 'Idea', 'noor'],
    ] as const
  ).map(
    ([name, what, status, owner], index): RowSpec => ({
      key: `tool-${index}`,
      name,
      by: owner,
      values: { 'What it does': what, Status: status, Owner: [owner] },
    })
  ),
};

const equipment: DatabaseSpec = {
  key: 'equipment',
  name: 'Equipment',
  title: 'Item',
  icon: icons.cabinet,
  parent: 'production',
  fields: {
    Status: {
      type: 'select',
      options: { Available: 'green', 'In use': 'blue', Broken: 'red' },
    },
    'Used by': { type: 'collaborator' },
    'Back on': { type: 'date' },
  },
  views: [{ name: 'All', layout: 'table', nameWidth: 220, sorts: ['Status'] }],
  rows: (
    [
      ['Drawing tablet 1', 'In use', 'leila', 30],
      ['Drawing tablet 2', 'Available', '', 0],
      ['Field recorder', 'In use', 'marcus', 3],
      ['Reference camera', 'Available', '', 0],
      ['Tripod (the good one)', 'In use', 'theo', 5],
      ['Tripod (the other one)', 'Broken', '', 0],
    ] as const
  ).map(
    ([name, status, user, back], index): RowSpec => ({
      key: `item-${index}`,
      name,
      values: {
        Status: status,
        ...(user && { 'Used by': [user], 'Back on': back }),
      },
    })
  ),
};

export const databases: DatabaseSpec[] = [
  projects,
  milestones,
  tasks,
  people,
  events,
  meetings,
  decisions,
  docs,
  tools,
  equipment,
];
