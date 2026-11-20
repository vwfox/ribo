/**
 * ribo files module: open, save, autosave and export.
 *
 * Designs are stored as emfts JSON (JSONResource). The autosave keeps the last
 * state in this browser's localStorage, so a reload does not lose work.
 */

import { watch } from 'tsm:vue'
import type { ModuleContext } from '@eclipse-daanse/tsm'
import { ACTIONS, DOCUMENT, KERNEL, NOTIFIER, type ExportFormat } from 'ribo-contracts'
import { checkMesh, encodeMesh, SOLID_TRIANGLE_LIMIT } from 'ribo-geometry'
import { download, fileStem, pickFile } from './files'
import { readMeshFile } from './meshes'

const AUTOSAVE_KEY = 'ribo.autosave'
/** Set while a restored autosave is being opened; still set on the next start, it kept ribo from starting */
const RESTORING_KEY = 'ribo.autosave.restoring'
/** Where an autosave that kept ribo from starting is put aside */
const SET_ASIDE_KEY = 'ribo.autosave.setAside'
/** How long ribo must keep running after the restore for the autosave to count as fine */
const RESTORE_SETTLE_MS = 4000
const AUTOSAVE_DELAY_MS = 800
/** Designs are saved as emfts JSON; XMI files open as well */
const DESIGN_EXTENSION = '.ribo.json'

const cleanups: (() => void)[] = []

function readAutosave(): string | null {
  try {
    return localStorage.getItem(AUTOSAVE_KEY)
  } catch {
    return null
  }
}

function writeAutosave(json: string): void {
  try {
    localStorage.setItem(AUTOSAVE_KEY, json)
  } catch {
    // Storage full or blocked: the design stays in memory, nothing else to do
  }
}

export async function activate(context: ModuleContext): Promise<void> {
  const document = context.services.getRequired(DOCUMENT)
  const kernel = context.services.getRequired(KERNEL)
  const notifier = context.services.getRequired(NOTIFIER)
  const actions = context.services.getRequired(ACTIONS)

  // An autosave whose restore never finished (a crash or a hang) is not opened again but put aside
  const storage = {
    get: (key: string) => {
      try {
        return localStorage.getItem(key)
      } catch {
        return null
      }
    },
    set: (key: string, value: string | null) => {
      try {
        if (value === null) localStorage.removeItem(key)
        else localStorage.setItem(key, value)
      } catch {
        // Storage blocked: no guard, nothing to put aside
      }
    },
  }
  const restored = readAutosave()
  if (restored && storage.get(RESTORING_KEY)) {
    storage.set(SET_ASIDE_KEY, restored)
    storage.set(AUTOSAVE_KEY, null)
    storage.set(RESTORING_KEY, null)
    notifier.error('Der zuletzt gespeicherte Stand hat ribo am Start gehindert und wurde nicht geöffnet. „Datei → Verworfenen Stand herunterladen“ sichert ihn.')
  } else if (restored) {
    storage.set(RESTORING_KEY, '1')
    try {
      document.load(restored)
    } catch (error) {
      context.log.warn('Autosave could not be restored', error)
    }
    // Only once ribo has kept running for a while did the restore go well
    const settled = setTimeout(() => storage.set(RESTORING_KEY, null), RESTORE_SETTLE_MS)
    cleanups.push(() => clearTimeout(settled))
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const stopWatch = watch(document.revision, () => {
    clearTimeout(timer)
    timer = setTimeout(() => writeAutosave(document.save()), AUTOSAVE_DELAY_MS)
  })
  cleanups.push(stopWatch, () => clearTimeout(timer))

  const hasBodies = () => (document.result.value?.bodies.length ?? 0) > 0

  async function exportAs(format: ExportFormat) {
    try {
      const blob = await kernel.export(document.plan.value, format, document.design.value.name || 'ribo', document.placements.value)
      download(blob, `${fileStem(document.design.value.name)}.${format}`)
    } catch (error) {
      notifier.error(`Export fehlgeschlagen: ${(error as Error).message}`)
    }
  }

  cleanups.push(
    actions.register({
      id: 'file.new',
      label: 'Neues Design',
      icon: 'pi pi-file',
      group: 'file',
      order: 0,
      run: () => {
        if (document.design.value.features.size() > 0 && !confirm('Aktuelles Design verwerfen?')) return
        document.newDesign()
      },
    }),
    actions.register({
      id: 'file.recover',
      label: 'Verworfenen Stand herunterladen',
      icon: 'pi pi-history',
      group: 'file',
      order: 90,
      // Only while an autosave that kept ribo from starting is set aside
      visible: () => storage.get(SET_ASIDE_KEY) !== null,
      run: () => {
        const json = storage.get(SET_ASIDE_KEY)
        if (!json) return
        download(new Blob([json], { type: 'application/json' }), `verworfen${DESIGN_EXTENSION}`)
        storage.set(SET_ASIDE_KEY, null)
      },
    }),
    actions.register({
      id: 'file.open',
      label: 'Öffnen',
      icon: 'pi pi-folder-open',
      group: 'file',
      order: 1,
      shortcut: 'Ctrl+O',
      run: async () => {
        const file = await pickFile(`${DESIGN_EXTENSION},.json,.ribo.xmi,.xmi`)
        if (!file) return
        try {
          document.load(await file.text())
          notifier.info(`${file.name} geöffnet`)
        } catch (error) {
          notifier.error(`Öffnen fehlgeschlagen: ${(error as Error).message}`)
        }
      },
    }),
    actions.register({
      id: 'file.importMesh',
      label: 'Netz importieren (STL, 3MF)',
      icon: 'pi pi-upload',
      group: 'file',
      order: 2.5,
      run: async () => {
        const file = await pickFile('.stl,.3mf')
        if (!file) return
        try {
          const mesh = readMeshFile(file.name, new Uint8Array(await file.arrayBuffer()))
          const triangleCount = mesh.triangles.length / 3
          if (triangleCount === 0) throw new Error('Die Datei enthält keine Dreiecke')
          const check = checkMesh(mesh)
          // Open or very fine meshes would only fail as solids: they start as references
          const solid = check.closed && triangleCount <= SOLID_TRIANGLE_LIMIT
          document.addMeshImport({ fileName: file.name, data: encodeMesh(mesh), triangleCount, mode: solid ? 'Solid' : 'Reference' })
          const count = triangleCount.toLocaleString('de-DE')
          if (solid) notifier.info(`${file.name} importiert (${count} Dreiecke) – wird in einen Körper umgewandelt`)
          else if (!check.closed) notifier.info(`${file.name} importiert als Referenz: das Netz ist nicht geschlossen (${check.openEdges + check.branchingEdges} fehlerhafte Kanten)`)
          else notifier.info(`${file.name} importiert als Referenz: ${count} Dreiecke sind zu viele für einen Körper`)
        } catch (error) {
          notifier.error(`Import fehlgeschlagen: ${(error as Error).message}`)
        }
      },
    }),
    actions.register({
      id: 'file.save',
      label: 'Speichern',
      icon: 'pi pi-save',
      group: 'file',
      order: 2,
      shortcut: 'Ctrl+S',
      run: () => {
        const json = document.save()
        download(new Blob([json], { type: 'application/json' }), `${fileStem(document.design.value.name)}${DESIGN_EXTENSION}`)
      },
    }),
    actions.register({
      id: 'file.export3mf',
      label: 'Als 3MF exportieren (3D-Druck, empfohlen)',
      icon: 'pi pi-download',
      group: 'file',
      order: 3,
      shortcut: 'Ctrl+E',
      enabled: hasBodies,
      run: () => exportAs('3mf'),
    }),
    actions.register({
      id: 'file.exportStl',
      label: 'Als STL exportieren',
      icon: 'pi pi-file-export',
      group: 'file',
      order: 4,
      enabled: hasBodies,
      run: () => exportAs('stl'),
    }),
    actions.register({
      id: 'file.exportStep',
      label: 'Als STEP exportieren',
      icon: 'pi pi-share-alt',
      group: 'file',
      order: 5,
      enabled: hasBodies,
      run: () => exportAs('step'),
    }),
  )
}

export async function deactivate(): Promise<void> {
  cleanups.splice(0).forEach((cleanup) => cleanup())
}
