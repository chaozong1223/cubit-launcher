import { safeStorage } from 'electron'
import type { I18nCipher } from './settings'

/**
 * Electron safeStorage-backed cipher for the DeepL API key. Mirrors the
 * CurseForge key handling: Windows DPAPI / macOS Keychain / Linux
 * libsecret/kwallet; the `basic_text` Linux backend means "no encryption" and
 * is treated as unavailable (key stays in memory only).
 */
export function createSafeStorageI18nCipher(): I18nCipher {
  const backend = (() => {
    try {
      return safeStorage.getSelectedStorageBackend()
    } catch {
      return 'unknown'
    }
  })()
  const available = (() => {
    try {
      return safeStorage.isEncryptionAvailable() && backend !== 'basic_text'
    } catch {
      return false
    }
  })()

  return {
    available,
    backend,
    encrypt(plain: string): Buffer {
      if (!available) throw new Error(`secure storage unavailable (${backend})`)
      return safeStorage.encryptString(plain)
    },
    decrypt(encrypted: Buffer): string {
      if (!available) throw new Error(`secure storage unavailable (${backend})`)
      return safeStorage.decryptString(encrypted)
    },
  }
}
