import { TeamMember, AcademicProjectInfo } from '../types/team';
import { INITIAL_TEAM_MEMBERS, INITIAL_ACADEMIC_INFO } from '../data/teamData';
import { sanitizeSafeExternalUrl } from './security';

export { sanitizeSafeExternalUrl };

const STORAGE_KEY_MEMBERS = 'resq_team_members';
const STORAGE_KEY_ACADEMIC = 'resq_academic_info';

/**
 * Validates image upload file
 */
export function validateImageUpload(file: File): { valid: boolean; error?: string } {
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (!allowedTypes.includes(file.type)) {
    return {
      valid: false,
      error: 'Only JPG, PNG, WEBP, or GIF images are permitted.'
    };
  }

  // Max 2MB
  const maxBytes = 2 * 1024 * 1024;
  if (file.size > maxBytes) {
    return {
      valid: false,
      error: 'File size must not exceed 2MB.'
    };
  }

  return { valid: true };
}

export function sanitizeSafeImageUrl(urlStr: unknown): string {
  if (typeof urlStr !== 'string') return '';
  const trimmed = urlStr.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/team-photos/') && !trimmed.includes('..') && !/[<>"']/.test(trimmed)) {
    return trimmed;
  }
  if (/^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return '';
  }
  return '';
}

/**
 * Validates a web URL safely
 */
export function isValidUrl(urlStr: string): boolean {
  return Boolean(sanitizeSafeExternalUrl(urlStr));
}

/**
 * Load team members from localStorage with fallback to initial data
 */
export function loadPersistedTeamMembers(): TeamMember[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_MEMBERS);
    if (!raw) return INITIAL_TEAM_MEMBERS;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      // Merge with initial data so updated photos, roles, and skills take effect immediately
      const merged = INITIAL_TEAM_MEMBERS.map((init) => {
        const found = parsed.find((p: any) => p.id === init.id || p.name === init.name);
        if (!found) return init;
        const safePhoto = sanitizeSafeImageUrl(found.photoUrl) || init.photoUrl || '';
        const safeGithub = sanitizeSafeExternalUrl(found.githubUrl) || init.githubUrl || '';
        const safeLinkedin = sanitizeSafeExternalUrl(found.linkedinUrl) || init.linkedinUrl || '';
        return {
          ...init,
          ...found,
          photoUrl: safePhoto,
          githubUrl: safeGithub,
          linkedinUrl: safeLinkedin,
          skills: found.skills && found.skills.length > 0 ? found.skills : init.skills,
          responsibilities:
            found.responsibilities && found.responsibilities.length > 0
              ? found.responsibilities
              : init.responsibilities,
          projectRole:
            found.projectRole && found.projectRole !== 'To be updated'
              ? found.projectRole
              : init.projectRole,
          shortBio:
            found.shortBio && found.shortBio !== 'To be updated'
              ? found.shortBio
              : init.shortBio
        };
      });
      return merged.sort((a, b) => a.displayOrder - b.displayOrder);
    }
  } catch (e) {
    console.warn('Could not read team members from localStorage', e);
  }
  return INITIAL_TEAM_MEMBERS;
}

/**
 * Save team members to localStorage
 */
export function savePersistedTeamMembers(members: TeamMember[]): void {
  try {
    localStorage.setItem(STORAGE_KEY_MEMBERS, JSON.stringify(members));
  } catch (e) {
    console.error('Could not save team members to localStorage', e);
  }
}

/**
 * Load academic project info with fallback
 */
export function loadPersistedAcademicInfo(): AcademicProjectInfo {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_ACADEMIC);
    if (!raw) return INITIAL_ACADEMIC_INFO;
    return JSON.parse(raw);
  } catch (e) {
    console.warn('Could not read academic info from localStorage', e);
  }
  return INITIAL_ACADEMIC_INFO;
}

/**
 * Save academic project info to localStorage
 */
export function savePersistedAcademicInfo(info: AcademicProjectInfo): void {
  try {
    localStorage.setItem(STORAGE_KEY_ACADEMIC, JSON.stringify(info));
  } catch (e) {
    console.error('Could not save academic info to localStorage', e);
  }
}

/**
 * Generates neutral initials avatar color and letters
 */
export function getInitialsAvatar(name: string): { initials: string; bgColor: string } {
  const parts = name.trim().split(/\s+/);
  const initials = parts.length > 1
    ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
    : (name[0] || 'R').toUpperCase();

  const colors = [
    'from-cyan-600 to-blue-700',
    'from-teal-600 to-emerald-700',
    'from-indigo-600 to-purple-700',
    'from-sky-600 to-cyan-800',
    'from-blue-600 to-indigo-800'
  ];

  // Deterministic pick based on string char codes
  let sum = 0;
  for (let i = 0; i < name.length; i++) {
    sum += name.charCodeAt(i);
  }
  const bgColor = colors[sum % colors.length];

  return { initials, bgColor };
}
