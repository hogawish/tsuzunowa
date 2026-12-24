import {
  bold,
  bullets,
  callout,
  code,
  columns,
  database,
  divider,
  gray,
  h2,
  h3,
  labelledTable,
  link,
  linkedView,
  p,
  page,
  steps,
  todos,
  toggle,
  type BlockSpec,
} from '../blocks';
import type { PageSpec } from '../builder';
import { icons } from '../icons';

const under =
  (parent: string) =>
  (
    key: string,
    name: string,
    icon: string,
    ...body: BlockSpec[]
  ): PageSpec => ({ key, name, icon, parent, body });
const top = under('studio');
const home = under('home');
const handbook = under('handbook');

const team = (
  key: string,
  name: string,
  icon: string,
  about: string,
  ...notes: BlockSpec[]
) =>
  home(
    key,
    name,
    icon,
    p(about),
    h2('Open tasks'),
    linkedView('tasks', `team:${name}`),
    h2('People'),
    linkedView('people', `team:${name}`),
    h2('Notes'),
    ...notes
  );

export const pages: PageSpec[] = [
  top(
    'home',
    'Studio Home',
    icons.house,
    p(
      'Tin Heron is a 12-person animation studio. Everything we are working on is linked from here.'
    ),
    callout(
      '📣',
      'yellow',
      p([
        bold('Ferry No. 9 client screening is coming up. '),
        'Please get your shots into review two days before.',
      ])
    ),
    columns(
      [
        h3('Start here'),
        page('handbook'),
        page('who'),
        page('pipeline-page'),
        page('sync'),
      ],
      [
        h3('Teams'),
        page('assets'),
        page('rigging'),
        page('animation'),
        page('lighting'),
        page('production'),
      ]
    ),
    h2('Projects'),
    linkedView('projects', 'Active'),
    h2('Due soon'),
    linkedView('tasks', 'Due soon'),
    h2('Coming up'),
    linkedView('events', 'Upcoming'),
    divider(),
    toggle(
      'All databases',
      columns(
        ['projects', 'milestones', 'tasks', 'people', 'events'].map(database),
        ['meetings', 'decisions', 'docs', 'tools', 'equipment'].map(database)
      )
    ),
    toggle(gray('Old stuff'), page('old-home'), page('parking-lot')),
    p(gray('This studio, its films and its people are all made up.'))
  ),

  home(
    'handbook',
    'Handbook',
    icons.books,
    p('How the studio runs. If something here is out of date, please fix it.'),
    page('onboarding'),
    page('hours'),
    page('time-off'),
    page('feedback'),
    page('expenses')
  ),
  home(
    'who',
    'Who does what',
    icons.people,
    p('Not sure who to ask? Production can point you to the right person.'),
    linkedView('people', 'By team')
  ),
  home(
    'pipeline-page',
    'Pipeline',
    icons.wrench,
    p('How a shot gets from storyboard to delivery.'),
    labelledTable(
      [
        {
          label: 'Layout',
          cells: ['Animation', 'Camera and staging approved'],
        },
        { label: 'Animation', cells: ['Animation', 'Blocking, then final'] },
        { label: 'FX', cells: ['Lighting', 'Half-resolution test approved'] },
        { label: 'Comp', cells: ['Lighting', 'Approved in the edit'] },
      ],
      [140, 160, 320]
    ),
    h2('Folders and names'),
    code(
      'plaintext',
      'show/shots/SH010/layout/SH010_layout_v003\nshow/shots/SH010/anim/SH010_anim_v012\nshow/assets/char/odile/rig/odile_rig_v007'
    ),
    bullets(
      'Always three digits for the version.',
      'Never overwrite a published version. Make a new one.',
      'Shots go up in tens so that we can add one in between.'
    ),
    h2('Tools'),
    linkedView('tools', 'All')
  ),
  home(
    'sync',
    'Weekly sync',
    icons.speech,
    p('Once a week at 10:00, 30 minutes. Add your topic before the meeting.'),
    h2('Topics for next time'),
    todos(
      'Do we need a second review slot on Thursdays? (Theo)',
      'Render machine quotes (Marcus)',
      'Who is around next week?'
    ),
    h2('Notes'),
    linkedView('meetings', 'Weekly sync'),
    h2('Decisions'),
    linkedView('decisions', 'Latest')
  ),

  team(
    'assets',
    'Assets',
    icons.dividers,
    'Characters, props and environments, from model to final surface.',
    bullets(
      'The shared palette file is locked. Ask Priya before changing it.',
      'Kit is making a small library of boat parts. Please reuse them.'
    )
  ),
  team(
    'rigging',
    'Rigging',
    icons.tools,
    'Rigs for the shows, and the small tools everybody uses.',
    p('Tool requests: add a task and set the team to Rigging.'),
    todos('x Shared face rig', 'Rope setup for the ferry', 'Faster cloud rig')
  ),
  team(
    'animation',
    'Animation',
    icons.clapper,
    'Layout and animation for every shot.',
    bullets(
      'Reviews are at 14:00 every day. Blocking first, polish after.',
      'Reference videos are welcome, however silly.'
    )
  ),
  team(
    'lighting',
    'Lighting',
    icons.sparkles,
    'Light, effects and the final image.',
    p('Render overnight if a shot takes more than 20 minutes a frame.'),
    todos('x Fog test for SH030', 'Try the storm with fewer particles')
  ),
  team(
    'production',
    'Production',
    icons.calendar,
    'Schedules, clients, budgets and everything around the work.',
    bullets(
      'Client calls go in the calendar with the Client type.',
      'Budgets are not kept here. Ask Maya.'
    )
  ),

  handbook(
    'onboarding',
    'Your first week',
    icons.seedling,
    p('Welcome! Nobody expects you to know everything by Friday.'),
    h3('Day 1'),
    todos(
      'Get your laptop and logins from Marcus',
      'Say hello at the 14:00 review',
      'Have lunch with your buddy'
    ),
    h3('Days 2 and 3'),
    todos('Read the Pipeline page', 'Open one finished shot and look around'),
    h3('By the end of the week'),
    todos('Publish something small', 'Tell Elena what was confusing')
  ),
  handbook(
    'hours',
    'Working hours and remote work',
    icons.compass,
    p('Core hours are 10:00 to 16:00. The rest is up to you.'),
    bullets(
      'Work from home when it suits you. Put it in the calendar.',
      'We do not plan overtime. If a schedule needs it, tell Maya early.',
      'Messages after hours can wait until the morning.'
    )
  ),
  handbook(
    'time-off',
    'Time off',
    icons.calendar,
    steps(
      'Check the calendar for deadlines on your show.',
      'Tell your lead.',
      'Add it to the calendar.'
    ),
    p('More than a week? Please give us a month of notice.'),
    p('If you are ill, send one message to your lead and go back to bed.')
  ),
  handbook(
    'feedback',
    'Giving notes',
    icons.speech,
    bullets(
      'Say what you see before you say how to fix it.',
      'One round of notes per version.',
      'The supervisor has the last word on a shot.'
    ),
    toggle(
      'Example',
      p([bold('Not so helpful: '), 'The turn feels off.']),
      p([
        bold('Better: '),
        'I lose track of her eyes in the turn around frame 40. Could the head lead?',
      ])
    )
  ),
  handbook(
    'expenses',
    'Expenses',
    icons.memo,
    p('Under $50: just buy it and keep the receipt. Over $50: ask Maya first.'),
    p('Send receipts to Elena by the 25th.')
  ),

  home(
    'old-home',
    'Home (old)',
    icons.cabinet,
    p('Replaced by Studio Home. Kept until we have moved the last links.'),
    todos('x Move the team pages', 'x Move the handbook', 'Reading list')
  ),
  home(
    'parking-lot',
    'Parking lot',
    icons.testTube,
    p('Half-formed ideas. Add anything.'),
    bullets(
      'A short made only with paper cut-outs?',
      'Open studio day in spring. Who would come?',
      'Turn the Biscuit rig into a free download (check with the client)',
      'better coffee'
    ),
    p(['Tool ideas go on the ', link('Rigging', 'rigging'), ' page.'])
  ),
];
