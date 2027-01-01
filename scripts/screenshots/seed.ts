/**
 * The sample instance that the documentation screenshots are taken of.
 *
 * Models, creators and tags come from scanning `demo-library`. This adds what a
 * scan cannot: people, collections, likes, notes, print history, the queue and
 * printers.
 *
 * Everything a page can show is fixed here, including dates and public ids
 * (which pick each card's colour). Two runs of the same code must produce the
 * same pixels, or every pull request would report changed screenshots.
 */
import { createHash } from 'node:crypto'
import { asc, eq, inArray, sql } from 'drizzle-orm'
import sharp from 'sharp'
import { schema, type Database } from '@pb/db'
import {
  createSpool,
  encryptSecret,
  ensureBambuPrinter,
  getPreviewStore,
  reconcilePrintUsage,
  spoolCodeCheck,
} from '@pb/core'
import { seedCameraJob, storeCameraPicture } from '@pb/core/camera-pictures'
import { renderPhoto } from '@pb/mesh'
import { createThrowawayAccount } from '../lib/throwaway-account'

export const NOW = new Date('2026-12-01T12:00:00Z')

export const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000)

/** Stable across runs, unlike the random ids a scan assigns. */
const stableId = (seed: string) => createHash('sha256').update(seed).digest('hex').slice(0, 12)

export async function seedPeople(db: Database, password: string) {
  const people = [
    ['Alex Morgan', 'alex@example.test', 'admin', 40],
    ['Jordan Lee', 'jordan@example.test', 'member', 30],
    ['Sam Taylor', 'sam@example.test', 'viewer', 20],
  ] as const
  const ids: string[] = []
  for (const [name, email, role, age] of people) {
    const id = await createThrowawayAccount(db, { name, email, password })
    await db
      .update(schema.user)
      .set({ role, createdAt: daysAgo(age) })
      .where(eq(schema.user.id, id))
    ids.push(id)
  }
  return { adminId: ids[0]!, email: people[0][1] }
}

export async function seed(db: Database, userId: string) {
  const models = await db.select().from(schema.models).orderBy(asc(schema.models.path))

  for (const [index, model] of models.entries()) {
    const added = daysAgo(models.length - index)
    await db
      .update(schema.models)
      .set({ publicId: stableId(model.path), createdAt: added, updatedAt: added })
      .where(eq(schema.models.id, model.id))
  }

  await db
    .update(schema.models)
    .set({ shareToken: '2x6z_XakJd', sharedAt: daysAgo(2), sharedBy: userId })
    .where(eq(schema.models.name, 'Spiral Vase'))

  for (const creator of await db.select().from(schema.creators)) {
    await db
      .update(schema.creators)
      .set({ publicId: stableId(creator.name) })
      .where(eq(schema.creators.id, creator.id))
  }

  await db.update(schema.scanRuns).set({
    createdAt: daysAgo(1),
    startedAt: daysAgo(1),
    finishedAt: daysAgo(1),
  })

  const byName = (name: string) => {
    const found = models.find((model) => model.name === name)
    if (!found) throw new Error(`The sample library has no model called "${name}"`)
    return found
  }

  async function collection(name: string, members: string[], parentId: string | null = null) {
    const [row] = await db
      .insert(schema.collections)
      .values({
        name,
        parentId,
        slug: name.toLowerCase().replaceAll(' ', '-'),
        publicId: stableId(name),
        createdAt: daysAgo(20),
      })
      .returning()
    if (members.length > 0) {
      await db.insert(schema.collectionModels).values(
        members.map((member, position) => ({
          collectionId: row!.id,
          modelId: byName(member).id,
          position,
        })),
      )
    }
    return row!.id
  }

  await collection('Desk setup', ['Cable Clips', 'Phone Stand', 'Hex Pencil Cup'])
  await collection('Print next', ['Bud Vase', 'Spool Holder'])
  const tabletop = await collection('Tabletop gaming', ['Dice Tower'])
  await collection('Terrain', ['Ruined Tower', 'Hill Terrain Tile'], tabletop)
  await collection('Chess', ['Chess Pawn'], tabletop)

  await db.insert(schema.modelRemixSources).values({
    modelId: byName('Bud Vase').id,
    sourceModelId: byName('Spiral Vase').id,
    name: 'Spiral Vase',
  })

  const runs = [
    ['Spool Holder', 'success', 5, 'Prusa MK4S', 'PETG', 214, 96, null, 2],
    ['Torus Knot Pendant', 'success', 5, 'Bambu P1S', 'PLA', 145, 55, 'Great overhangs.', 4],
    ['Chess Pawn', 'success', 4, 'Ender 3 V3', 'PLA', 62, 18, null, 7],
    ['Cable Clips', 'success', 4, 'Prusa MK4S', 'PETG', 38, 12, null, 9],
    ['Spiral Vase', 'failed', 2, 'Bambu P1S', 'PLA', 90, 34, 'Lifted at one corner.', 12],
  ] as const
  for (const [name, status, rating, printerName, material, minutes, grams, notes, age] of runs) {
    await db.insert(schema.printRuns).values({
      modelId: byName(name).id,
      userId,
      status,
      rating,
      printerName,
      material,
      layerHeightMm: '0.2',
      nozzleMm: '0.4',
      durationMin: minutes,
      filamentUsedG: String(grams),
      notes,
      startedAt: daysAgo(age),
      finishedAt: daysAgo(age),
      createdAt: daysAgo(age),
    })
  }

  const notes = [
    ['Print the clips on their side so the layers run around the curve.', 6],
    ['The 8 mm clip is snug on braided cable. Scale it to 105% for those.', 3],
  ] as const
  // The later note is about a print, as the docs describe.
  const [printed] = await db
    .select()
    .from(schema.printRuns)
    .where(eq(schema.printRuns.modelId, byName('Cable Clips').id))
  for (const [body, age] of notes) {
    await db.insert(schema.modelNotes).values({
      modelId: byName('Cable Clips').id,
      printRunId: age === 3 ? printed!.id : null,
      userId,
      body,
      createdAt: daysAgo(age),
      updatedAt: daysAgo(age),
    })
  }

  await db.insert(schema.printHosts).values([
    {
      name: 'Voron 2.4',
      manufacturer: 'Voron',
      model: '2.4 350',
      protocol: 'moonraker',
      endpoint: 'http://voron.local:7125',
    },
    // Two with no connection, which is most of what people own.
    { name: 'Ender 3 V3', manufacturer: 'Creality', model: 'Ender 3 V3' },
    { name: 'Resin corner', manufacturer: 'Elegoo', model: 'Saturn 4 Ultra' },
    {
      name: 'Workshop MK4S',
      manufacturer: 'Prusa',
      model: 'MK4S',
      protocol: 'prusalink',
      endpoint: 'http://192.168.1.42',
      // Never read: the page only says that a key is stored.
      credentials: 'placeholder',
    },
  ])
  // Adding a printer claims the prints already logged under its name.
  await db.execute(sql`
    UPDATE print_runs SET print_host_id = h.id FROM print_hosts h
    WHERE h.name = print_runs.printer_name`)

  const requests = [
    ['Rocket', 'Rocket Shelf Ornament', 2, 'printing', 'Sam', 'Voron 2.4', '2099-08-14', null],
    [
      'Cable Clips',
      'Cable Clips',
      4,
      'requested',
      'Priya',
      null,
      '2099-08-16',
      'For braided cable, 8 mm.',
    ],
    [
      'Spiral Vase',
      'Spiral Vase',
      1,
      'reprint',
      'Jordan',
      'Workshop MK4S',
      '2099-08-20',
      'Lifted at a corner.',
    ],
    [
      'Kitchen roll holder',
      null,
      1,
      'requested',
      'Sam',
      null,
      null,
      'Wall mounted, about 28 cm wide. Needs designing.',
    ],
    ['Phone Stand', 'Phone Stand', 1, 'requested', 'Priya', null, '2026-11-30', null],
    ['Chess Pawn', 'Chess Pawn', 1, 'done', 'Jordan', 'Voron 2.4', null, null],
  ] as const
  const people = await db
    .insert(schema.requesters)
    .values(['Sam', 'Priya', 'Jordan'].map((name) => ({ name })))
    .returning()
  const hosts = await db.select().from(schema.printHosts)
  for (const [index, request] of requests.entries()) {
    const [title, name, quantity, status, person, printer, due, notes] = request
    // As the app adds them: a request for each copy, of which only the first has been started.
    const copies = Array.from({ length: quantity }, (_, copy) => ({
      title,
      notes,
      modelId: name ? byName(name).id : null,
      status: copy === 0 ? status : ('requested' as const),
      requesterId: people.find((row) => row.name === person)!.id,
      requestedBy: person,
      printHostId: hosts.find((row) => row.name === printer)?.id ?? null,
      printerName: printer,
      // Fixed, and far off, so that how many are overdue does not depend on today.
      dueAt: due === null ? null : new Date(`${due}T12:00:00Z`),
      closedAt: status === 'done' ? daysAgo(1) : null,
      createdBy: userId,
      createdAt: daysAgo(6 - index),
    }))
    await db.insert(schema.printRequests).values(copies)
  }

  const [created] = await db
    .insert(schema.lists)
    .values({ userId, name: 'Liked', slug: 'liked', kind: 'liked' })
    .onConflictDoNothing()
    .returning()
  const likedId =
    created?.id ??
    (
      await db
        .select()
        .from(schema.lists)
        .where(sql`user_id = ${userId} AND kind = 'liked'`)
    )[0]!.id
  const liked = ['Cable Clips', 'Spiral Vase', 'Torus Knot Pendant', 'Ruined Tower']
  for (const [index, name] of liked.entries()) {
    await db.insert(schema.listItems).values({
      listId: likedId,
      modelId: byName(name).id,
      position: index,
      createdAt: daysAgo(index + 1),
    })
  }

  await seedFilament(db, userId)
  await seedProjects(db, userId)
  await seedPrinter(db)

  /** The address of each model's page, by name. */
  return Object.fromEntries(models.map((model) => [model.name, `/models/${stableId(model.path)}`]))
}

/**
 * Six spools on two shelves and a dry box, one of them low, with the sample
 * prints drawn from them so each spool has a usage history.
 */
async function seedFilament(db: Database, userId: string) {
  // `name` is the product line; the app adds the colour after it.
  // `remaining` is what is left after the sample prints in `printed` drew from the spool.
  const spools = [
    {
      label: 'Shelf A1',
      location: 'Shelf A',
      brand: 'Prusament',
      name: 'Prusament PLA',
      colour: 'Galaxy Black',
      material: 'PLA',
      hex: '#1f1f24',
      remaining: 454,
      printed: ['Torus Knot Pendant'],
    },
    {
      label: 'Shelf A2',
      location: 'Shelf A',
      brand: 'Polymaker',
      name: 'PolyTerra PLA',
      colour: 'Sage Green',
      material: 'PLA',
      hex: '#8fa98a',
      remaining: 560,
      printed: [],
    },
    {
      label: 'Dry box',
      location: 'Dry box',
      brand: 'Bambu Lab',
      name: 'PETG HF',
      colour: 'Orange',
      material: 'PETG',
      hex: '#f07a1f',
      remaining: 313,
      printed: ['Spool Holder', 'Cable Clips'],
    },
    {
      label: 'Shelf B1',
      location: 'Shelf B',
      brand: 'eSun',
      name: 'PLA+',
      colour: 'Bone White',
      material: 'PLA',
      hex: '#ece6d6',
      remaining: 893,
      printed: ['Chess Pawn'],
    },
    // Below its 100 g low-stock threshold, so the list shows a warning.
    {
      label: 'Shelf B2',
      location: 'Shelf B',
      brand: 'Overture',
      name: 'Silk PLA',
      colour: 'Gold',
      material: 'PLA',
      hex: '#d4a531',
      remaining: 30,
      printed: ['Spiral Vase'],
    },
    {
      label: 'Shelf B3',
      location: 'Shelf B',
      brand: 'Sunlu',
      name: 'PLA Meta',
      colour: 'Teal',
      material: 'PLA',
      hex: '#21a39a',
      remaining: 621,
      printed: [],
    },
  ]

  const runs = await db
    .select({
      id: schema.printRuns.id,
      status: schema.printRuns.status,
      grams: schema.printRuns.filamentUsedG,
      at: schema.printRuns.createdAt,
      model: schema.models.name,
    })
    .from(schema.printRuns)
    .innerJoin(schema.models, eq(schema.models.id, schema.printRuns.modelId))

  for (const [
    index,
    { label, location, brand, name, colour, material, hex, remaining, printed },
  ] of spools.entries()) {
    const used = runs.filter((run) => printed.includes(run.model))
    const opening = remaining + used.reduce((sum, run) => sum + Number(run.grams), 0)
    const spoolId = await createSpool(
      db,
      {
        filament: { name, brand, material, colorName: colour, colorHex: hex, diameterMm: 1.75 },
        label,
        location,
        // Made up at random otherwise, which would change every picture of a label.
        code: `PRB${index}XY` + spoolCodeCheck(`PRB${index}XY`),
        nominalWeightG: 1000,
        remainingG: opening,
        purchaseCost: 24.99,
        lowStockG: 100,
      },
      userId,
    )
    for (const run of used) {
      await db.transaction((tx) =>
        reconcilePrintUsage(
          tx,
          run.id,
          [{ spoolId, grams: Number(run.grams) }],
          run.status,
          run.status,
          userId,
        ),
      )
      await db
        .update(schema.filamentStockChanges)
        .set({ createdAt: run.at })
        .where(eq(schema.filamentStockChanges.printRunId, run.id))
    }
    // Spools list in the order they were added, and their history shows dates.
    const added = new Date(daysAgo(30).getTime() + index * 60_000)
    await db
      .update(schema.filamentSpools)
      .set({ createdAt: added, updatedAt: added })
      .where(eq(schema.filamentSpools.id, spoolId))
    await db
      .update(schema.filamentStockChanges)
      .set({ createdAt: added })
      .where(
        sql`${schema.filamentStockChanges.spoolId} = ${spoolId} AND ${schema.filamentStockChanges.kind} = 'opening'`,
      )
  }
  await db.update(schema.filaments).set({ createdAt: daysAgo(30), updatedAt: daysAgo(30) })
}

/**
 * A Bambu Lab printer partway through a print, so the dashboard shows printer
 * status. Written straight into the monitor's tables: the sample instance holds
 * the monitor's lease (see instance.ts), so the worker never signs in to Bambu
 * Cloud with this placeholder and never overwrites the status. The timestamps
 * are refreshed while the instance runs, because the dashboard treats a status
 * older than a minute and a half as stale.
 */
/** Bambu's id for the seeded printer's current job, which its camera pictures are filed under. */
const SAMPLE_JOB_ID = 'sample-gridfinity'

export async function seedPrinter(db: Database) {
  const [connection] = await db
    .insert(schema.bambuCloudConnection)
    .values({
      id: 'instance',
      mqttUsername: 'u_sample',
      credentials: encryptSecret('sample-instance-placeholder'),
    })
    .returning()
  const [printer] = await db
    .insert(schema.bambuCloudPrinters)
    .values({
      serial: '0309CA000000000',
      name: 'Workshop printer',
      model: 'Bambu Lab A1 mini',
      selected: true,
      watchedSince: daysAgo(5),
    })
    .returning()
  // As choosing it on the Printers screen would.
  await db.transaction((tx) => ensureBambuPrinter(tx, printer!))
  /*
   * Listed long enough for some of its maintenance to have come due. Counted
   * from today, not NOW: the server works out what is due by its own clock.
   */
  await db
    .update(schema.printHosts)
    .set({ maintenanceSince: new Date(Date.now() - 33 * 86_400_000) })
    .where(eq(schema.printHosts.bambuSerial, printer!.serial))
  await db.insert(schema.bambuCloudStatus).values({
    printerId: printer!.id,
    connectionGeneration: connection!.generation,
    availability: 'online',
    snapshot: {
      state: 'printing',
      jobName: 'Gridfinity Bin 3x2',
      jobId: SAMPLE_JOB_ID,
      progress: 62,
      minutesRemaining: 47,
    },
    temperatures: { nozzle: 220, nozzleTarget: 220, bed: 65, bedTarget: 65 },
    reportAt: new Date(),
    updatedAt: new Date(),
  })
}

/** After the spools, because a project plans filament as well as holding the rest. */
export async function seedProjects(db: Database, userId: string) {
  const add = async (values: Omit<typeof schema.projects.$inferInsert, 'createdBy'>) => {
    const [row] = await db
      .insert(schema.projects)
      .values({ ...values, createdBy: userId, createdAt: daysAgo(14), updatedAt: daysAgo(14) })
      .returning()
    return row!.id
  }
  const modelIds = async (names: string[]) =>
    (await db.select().from(schema.models).where(inArray(schema.models.name, names))).map(
      (model) => model.id,
    )

  const desk = await add({
    name: 'Desk makeover',
    notes: 'Everything for the new desk. Teal where there is a choice.',
    // Far off, so that being overdue does not depend on today.
    dueAt: new Date('2099-03-14T12:00:00Z'),
  })
  const deskModels = await modelIds(['Cable Clips', 'Phone Stand', 'Hex Pencil Cup', 'Bud Vase'])
  await db
    .insert(schema.projectModels)
    .values(deskModels.map((modelId) => ({ projectId: desk, modelId, createdAt: daysAgo(14) })))
  for (const table of [schema.printRequests, schema.printRuns]) {
    await db.update(table).set({ projectId: desk }).where(inArray(table.modelId, deskModels))
  }
  const filaments = await db.select().from(schema.filaments).orderBy(asc(schema.filaments.name))
  for (const [index, filament] of filaments.slice(0, 2).entries()) {
    await db
      .insert(schema.projectFilaments)
      .values({ projectId: desk, filamentId: filament.id, plannedG: index === 0 ? '250' : '120' })
  }

  const games = await add({ name: 'Games night', status: 'on_hold' })
  await db.insert(schema.projectModels).values(
    (await modelIds(['Dice Tower', 'Chess Pawn'])).map((modelId) => ({
      projectId: games,
      modelId,
    })),
  )
  await add({ name: 'Christmas presents', status: 'done' })
}

/**
 * A connected Shopify shop with orders to review, for the Shopify screenshot.
 * Seeded late like the cameras, so the other screens do not mention a shop. The
 * sample instance holds the Shopify monitor's lease, so nothing contacts it.
 */
export async function seedShopify(db: Database) {
  await db.insert(schema.shopifyConnection).values({
    id: 'instance',
    shopDomain: 'sample-prints.myshopify.com',
    shopName: 'Sample Prints',
    clientId: 'sample-client-id',
    clientSecret: encryptSecret('sample-instance-placeholder'),
    importNames: true,
    syncedThrough: NOW,
    lastSyncAt: new Date(NOW.getTime() - 2 * 60_000),
  })
  const [clips] = await db.select().from(schema.models).where(eq(schema.models.name, 'Cable Clips'))
  await db.insert(schema.shopifyProductRules).values([
    { productId: 'clips', title: 'Cable clips', decision: 'print', modelId: clips!.id },
    { productId: 'card', title: 'Gift card', decision: 'ignore' },
  ])
  const waiting = [
    ['#1042', 'Spiral vase', 'White', 'vase', 1, 'Morgan Lee', null],
    ['#1043', 'Spiral vase', 'White', 'vase', 2, 'Riley Chen', null],
    ['#1043', 'Pet tag', 'Small', 'tag', 1, 'Riley Chen', 'Engraving: Biscuit'],
    ['#1044', 'Sticker pack', null, 'stickers', 1, 'Casey Brown', null],
  ] as const
  await db.insert(schema.shopifyOrderLines).values(
    waiting.map(([order, title, variantTitle, product, wanted, customerName, details], index) => ({
      lineId: `line-${index}`,
      orderId: order,
      orderName: order,
      orderedAt: new Date(NOW.getTime() - (10 - index) * 3_600_000),
      productId: product,
      variantId: product,
      title,
      variantTitle,
      details,
      customerName,
      wanted,
    })),
  )
}

/** Keeps the seeded printer status fresh, as a running monitor would. */
export async function refreshPrinter(db: Database) {
  await db.update(schema.bambuCloudStatus).set({ reportAt: new Date(), updatedAt: new Date() })
}

/**
 * A Blink camera beside the seeded Bambu printer, for the camera screenshots.
 *
 * Seeded after the other screens are taken, so only the camera shots show
 * pictures. The Blink monitor never runs against these placeholder
 * credentials: the sample instance holds its lease, as it does the Bambu
 * monitor's (instance.ts).
 *
 * The "camera pictures" are the sample models' own thumbnails on a plain
 * backdrop, revealed from the bottom up as the print progresses, so they are
 * the same on every run.
 */
export async function seedCameras(db: Database) {
  async function thumbnailOf(model: string) {
    const [row] = await db
      .execute<{ thumb_key: string }>(
        sql`
      SELECT f.thumb_key FROM model_files f JOIN models m ON m.id = f.model_id
      WHERE m.name = ${model} AND f.thumb_key IS NOT NULL ORDER BY f.filename LIMIT 1`,
      )
      .then((r) => r.rows)
    const data = row && (await getPreviewStore().read(row.thumb_key))
    if (!data) throw new Error(`No thumbnail for "${model}" to make camera pictures from`)
    return data
  }

  const backdrop = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720">
    <defs><linearGradient id="wall" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#3b4048"/><stop offset="1" stop-color="#22262c"/></linearGradient></defs>
    <rect width="1280" height="720" fill="url(#wall)"/>
    <polygon points="250,640 1030,640 1160,720 120,720" fill="#1a1c20"/>
    <rect x="250" y="632" width="780" height="10" fill="#4a4f58"/></svg>`)

  async function frame(thumb: Buffer, progress: number) {
    const size = 520
    const model = await sharp(thumb)
      .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer()
    const keep = Math.max(1, Math.round((size * progress) / 100))
    const layers = await sharp(model)
      .extract({ left: 0, top: size - keep, width: size, height: keep })
      .toBuffer()
    const jpeg = await sharp(backdrop)
      .composite([{ input: layers, left: 380, top: 120 + size - keep }])
      .jpeg({ quality: 82 })
      .toBuffer()
    const rendition = await renderPhoto(jpeg)
    if (!rendition) throw new Error('Could not render a sample camera picture')
    return rendition
  }

  const [printer] = await db
    .select()
    .from(schema.bambuCloudPrinters)
    .where(eq(schema.bambuCloudPrinters.selected, true))
  if (!printer) throw new Error('seedPrinter must run before seedCameras')

  await db.insert(schema.blinkConnection).values({
    id: 'instance',
    hardwareId: '6F1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D',
    accountId: 1000001,
    tier: 'prod',
    credentials: encryptSecret(
      JSON.stringify({ accessToken: 'placeholder', refreshToken: 'placeholder', expiresAt: 0 }),
    ),
  })
  const taken = new Date(NOW.getTime() - 4 * 60_000)
  const [camera] = await db
    .insert(schema.blinkCameras)
    .values([
      {
        blinkId: 1001,
        networkId: 2001,
        kind: 'default',
        productType: 'catalina_indoor',
        name: 'Printer cam',
        bambuPrinterId: printer.id,
        intervalMin: 10,
        onBattery: false,
        battery: 'ok',
        lastAttemptAt: taken,
        lastSnapAt: taken,
      },
      {
        blinkId: 1002,
        networkId: 2001,
        kind: 'default',
        productType: 'catalina',
        name: 'Garage',
        onBattery: true,
        battery: 'ok',
      },
    ])
    .returning()

  const bin = await thumbnailOf('Gridfinity Bin 3x2')
  const [binJob] = await db
    .insert(schema.printCameraJobs)
    .values({
      bambuPrinterId: printer.id,
      printerName: printer.name,
      jobKey: `bambu:${SAMPLE_JOB_ID}`,
      jobName: 'Gridfinity Bin 3x2',
      startedAt: new Date(NOW.getTime() - 80 * 60_000),
    })
    .returning()
  for (const [moment, progress, minutesAgo] of [
    ['start', 4, 78],
    ['progress', 33, 40],
    ['progress', 62, 4],
  ] as const) {
    await storeCameraPicture(db, {
      cameraId: camera!.id,
      jobId: binJob!.id,
      moment,
      progress,
      rendition: await frame(bin, progress),
      takenAt: new Date(NOW.getTime() - minutesAgo * 60_000),
    })
  }

  const pictures = async (thumb: Buffer, start: Date, steps: number[]) =>
    Promise.all(
      steps.map(async (progress, index) => ({
        moment:
          index === 0
            ? ('start' as const)
            : index === steps.length - 1
              ? ('end' as const)
              : ('progress' as const),
        progress,
        takenAt: new Date(start.getTime() + index * 20 * 60_000),
        rendition: await frame(thumb, progress),
      })),
    )

  // Attached to the logged Torus Knot Pendant print, so its history shows the pictures.
  const pendantStart = daysAgo(5)
  const pendantJob = await seedCameraJob(db, {
    printerName: printer.name,
    jobName: 'Torus Knot Pendant',
    startedAt: pendantStart,
    endedAt: new Date(pendantStart.getTime() + 145 * 60_000),
    pictures: await pictures(
      await thumbnailOf('Torus Knot Pendant'),
      pendantStart,
      [3, 20, 38, 55, 72, 88, 100],
    ),
  })
  const [pendantRun] = await db
    .execute<{ id: string }>(
      sql`
    SELECT r.id FROM print_runs r JOIN models m ON m.id = r.model_id
    WHERE m.name = 'Torus Knot Pendant' LIMIT 1`,
    )
    .then((r) => r.rows)
  await db
    .update(schema.printCameraJobs)
    .set({ printRunId: pendantRun!.id })
    .where(eq(schema.printCameraJobs.id, pendantJob))

  // Not logged yet, so the Cable Clips page offers it when logging a print.
  const clipsStart = daysAgo(1)
  await seedCameraJob(db, {
    printerName: printer.name,
    jobName: 'cable_clip_8mm',
    startedAt: clipsStart,
    endedAt: new Date(clipsStart.getTime() + 38 * 60_000),
    pictures: await pictures(await thumbnailOf('Cable Clips'), clipsStart, [5, 50, 100]),
  })
}

/**
 * Turns on writes for the sample library, which is read-only like most real
 * ones. The controls that change a model's files are hidden until it is, and
 * the other screens show what most people see.
 */
export async function allowChanges(db: Database) {
  await db.update(schema.libraries).set({ allowWrites: true })
}
