'use client';

import { useState, useEffect, useRef } from 'react';
import { useSession, signOut } from 'next-auth/react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { appointmentsAPI, dossiersAPI, userAPI, creneauxAPI } from '@/lib/api';
import { DateInput as DateInputComponent } from '@/components/ui/DateInput';
import { Toast } from '@/components/ui/Toast';

function Button({ children, variant = 'default', className = '', ...props }: any) {
  const baseClasses = 'inline-flex items-center justify-center rounded-md text-sm font-medium transition-colors';
  const variantClasses = {
    default: 'bg-orange-500 text-white hover:bg-orange-600 shadow-md font-semibold',
    outline: 'border border-input bg-background hover:bg-accent hover:text-accent-foreground',
    ghost: 'hover:bg-accent hover:text-accent-foreground',
  };
  return <button className={`${baseClasses} ${variantClasses[variant]} ${className}`} {...props}>{children}</button>;
}

function Input({ className = '', type, value, onChange, ...props }: any) {
  // Pour les champs de date, utiliser le composant DateInput qui garantit le format jour/mois/année
  if (type === 'date') {
    return (
      <DateInputComponent
        value={value || ''}
        onChange={(newValue) => {
          if (onChange) {
            const syntheticEvent = {
              target: { value: newValue },
              currentTarget: { value: newValue }
            } as React.ChangeEvent<HTMLInputElement>;
            onChange(syntheticEvent);
          }
        }}
        className={`flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 ${className}`}
        {...props}
      />
    );
  }
  
  return <input type={type} className={`flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 ${className}`} {...props} />;
}

function Textarea({ className = '', ...props }: any) {
  return <textarea className={`flex min-h-[80px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 ${className}`} {...props} />;
}

function Label({ htmlFor, children, className = '' }: any) {
  return <label htmlFor={htmlFor} className={`text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70 ${className}`}>{children}</label>;
}

const categories = {
  sejour_titres: {
    label: 'Séjour et titres de séjour',
    types: [
      { value: 'premier_titre_etudiant', label: 'Demande de premier titre de séjour (étudiant)' },
      { value: 'premier_titre_salarie', label: 'Demande de premier titre de séjour (salarié)' },
      { value: 'premier_titre_vie_privée', label: 'Demande de premier titre de séjour (vie privée et familiale)' },
      { value: 'premier_titre_malade', label: 'Demande de premier titre de séjour (étranger malade)' },
      { value: 'premier_titre_retraite', label: 'Demande de premier titre de séjour (retraité)' },
      { value: 'premier_titre_visiteur', label: 'Demande de premier titre de séjour (visiteur)' },
      { value: 'renouvellement_titre', label: 'Renouvellement d\'un titre de séjour' },
      { value: 'changement_statut', label: 'Changement de statut' },
      { value: 'carte_talent', label: 'Carte Talent' },
      { value: 'carte_resident', label: 'Demande de carte de résident ou de carte de 10 ans' },
      { value: 'regularisation_travail', label: 'Régularisation par le travail' },
      { value: 'regularisation_humanitaire', label: 'Régularisation pour motifs humanitaires' },
    ]
  },
  contentieux_administratif: {
    label: 'Contentieux administratif',
    types: [
      { value: 'recours_gracieux', label: 'Recours gracieux contre un refus de titre' },
      { value: 'recours_hierarchique', label: 'Recours hiérarchique contre un refus de titre' },
      { value: 'recours_absence_reponse', label: 'Recours contentieux - Absence de réponse à une demande de titre' },
      { value: 'recours_refus_sejour', label: 'Recours contentieux - Refus de séjour' },
      { value: 'recours_refus_enregistrement', label: 'Recours contentieux - Refus d\'enregistrement de la demande' },
    ]
  },
  asile: {
    label: 'Asile',
    types: [
      { value: 'demande_asile', label: 'Demande d\'asile' },
      { value: 'recours_cnda', label: 'Recours CNDA' },
    ]
  },
  regroupement_familial: {
    label: 'Regroupement familial',
    types: [
      { value: 'preparation_dossier_regroupement', label: 'Préparation du dossier de regroupement familial' },
    ]
  },
  nationalite_francaise: {
    label: 'Nationalité française',
    types: [
      { value: 'acquisition_nationalite', label: 'Acquisition de la nationalité française' },
    ]
  },
  eloignement_urgence: {
    label: 'Éloignement et urgence',
    types: [
      { value: 'contestation_oqtf', label: 'Contestation d\'une OQTF' },
    ]
  },
  constitution_societe: {
    label: 'Constitution de société',
    types: [
      { value: 'constitution_societe_senegal', label: 'Constitution - entreprise / société au Sénégal' },
      { value: 'constitution_societe_france', label: 'Constitution - entreprise / société en France' },
    ]
  },
  autre: {
    label: 'Autre',
    types: [
      { value: 'autre', label: 'Autre demande' },
    ]
  }
};

const getCategorieLabel = (categorie: string) => {
  return categories[categorie as keyof typeof categories]?.label || categorie;
};

const getTypeLabel = (categorie: string, type: string) => {
  const categorieTypes = categories[categorie as keyof typeof categories]?.types || [];
  const typeObj = categorieTypes.find(t => t.value === type);
  return typeObj?.label || type;
};

const RDV_MOTIFS_OPTIONS = [
  { value: 'premiere_demande_titre', label: 'Je fais une première demande de titre de séjour' },
  { value: 'renouvellement_titre', label: 'Je demande le renouvellement de mon titre de séjour' },
  { value: 'changement_statut', label: 'Je demande un changement de statut' },
  { value: 'regroupement_familial', label: 'Je demande un regroupement familial' },
  { value: 'nationalite_francaise', label: 'Je demande la nationalité française' },
  { value: 'demande_visa', label: 'Je demande un visa' },
  { value: 'demande_carte_resident', label: 'Je demande une carte de résident' },
  { value: 'pas_reponse_titre', label: 'Je n’ai pas eu de réponse à ma demande de titre de séjour' },
  { value: 'pas_reponse_visa', label: 'Je n’ai pas eu de réponse à ma demande de visa' },
  { value: 'conteste_refus_titre', label: 'Je conteste un refus de titre de séjour' },
  { value: 'conteste_oqtf', label: 'J’ai reçu une OQTF (obligation de quitter le territoire)' },
  { value: 'constitution_societe_senegal', label: 'Constitution de société - Sénégal' },
  { value: 'constitution_societe_france', label: 'Constitution de société - France' },
  { value: 'autre', label: 'Autre' },
];

const DEFAULT_RDV_HEURES = [
  '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
  '14:00', '14:30', '15:00', '15:30', '16:00', '16:30', '17:00',
];

/** Rendez-vous terminé côté métier : statut ou marqué effectué (sans imposer archived). */
function isRdvTerminated(rdv: any) {
  const s = rdv.statut || '';
  return s === 'termine' || s === 'terminé' || rdv.effectue === true;
}

function getDateRangeForFilter(period: string) {
  if (period === 'all') return null;
  const now = new Date();
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (period === 'week') start.setDate(start.getDate() - 7);
  if (period === 'month') start.setDate(start.getDate() - 30);
  return { dateFrom: start.toISOString(), dateTo: end.toISOString() };
}

function getRdvSlaInfo(rdv: any) {
  const status = String(rdv?.statut || '');
  if (rdv?.archived || isRdvTerminated(rdv) || status === 'annule' || status === 'annulé') return null;
  const createdAt = rdv?.createdAt ? new Date(rdv.createdAt) : null;
  if (!createdAt || Number.isNaN(createdAt.getTime())) return null;
  const elapsedHours = Math.floor((Date.now() - createdAt.getTime()) / (1000 * 60 * 60));
  if (elapsedHours < 24) return { label: 'Nouveau <24h', classes: 'bg-emerald-100 text-emerald-800' };
  if (elapsedHours < 48) return { label: 'A traiter <48h', classes: 'bg-amber-100 text-amber-900' };
  return { label: 'Urgent >48h', classes: 'bg-red-100 text-red-800' };
}

export default function AdminRendezVousPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [rendezVous, setRendezVous] = useState<any[]>([]);
  const [filter, setFilter] = useState('all'); // all, today, week, month
  const [statusFilter, setStatusFilter] = useState<'all' | 'en_attente' | 'confirme' | 'annule' | 'termine' | 'archived'>('all');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [deletingAppointmentId, setDeletingAppointmentId] = useState<string | null>(null);
  const [editingRdv, setEditingRdv] = useState<any | null>(null);
  const [showAdminBookingModal, setShowAdminBookingModal] = useState(false);
  const [clientUsers, setClientUsers] = useState<any[]>([]);
  const [loadingClientUsers, setLoadingClientUsers] = useState(false);
  const [adminBookingSlots, setAdminBookingSlots] = useState<string[]>(DEFAULT_RDV_HEURES);
  const [loadingAdminSlots, setLoadingAdminSlots] = useState(false);
  const [adminBookingSubmitting, setAdminBookingSubmitting] = useState(false);
  const [adminBookingError, setAdminBookingError] = useState<string | null>(null);
  /** Création par admin : désactivables côté API (voir POST /appointments) */
  const [adminBookingInformClient, setAdminBookingInformClient] = useState(true);
  const [adminBookingInformTeam, setAdminBookingInformTeam] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [viewMode, setViewMode] = useState<'calendar' | 'list'>('list');
  const [calPopupRdv, setCalPopupRdv] = useState<any>(null);
  const [calWeekOffset, setCalWeekOffset] = useState(0);
  // Fonction pour obtenir la date du jour au format YYYY-MM-DD
  const getTodayDate = () => new Date().toISOString().split('T')[0];
  const [adminBookingForm, setAdminBookingForm] = useState({
    forUserId: '',
    nom: '',
    prenom: '',
    email: '',
    telephone: '',
    date: '',
    heure: '',
    motif: 'premiere_demande_titre',
    description: '',
  });

  const [editFormData, setEditFormData] = useState({
    statut: '',
    date: getTodayDate(),
    heure: '',
    motif: '',
    description: '',
    notes: ''
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showCreateDossierModal, setShowCreateDossierModal] = useState(false);
  const [appointmentForDossier, setAppointmentForDossier] = useState<any | null>(null);
  /** Rattachement explicite du RDV en cours de création à un dossier (query ?dossierId=…) */
  const [appointmentLinkedDossierId, setAppointmentLinkedDossierId] = useState<string | null>(null);
  const appointmentDeepLinkRef = useRef<string | null>(null);
  const [isCreatingDossier, setIsCreatingDossier] = useState(false);
  const [dossierFormData, setDossierFormData] = useState({
    titre: '',
    description: '',
    categorie: 'autre',
    type: '',
    priorite: 'normale'
  });

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.push('/auth/signin');
    } else if (session) {
      const userRole = (session.user as any)?.role;
      const isAuthorized = userRole === 'admin' || userRole === 'superadmin';
      if (!isAuthorized) {
        router.push('/client');
      } else if (status === 'authenticated') {
        loadAppointments();
      }
    }
  }, [session, status, router, filter]);

  useEffect(() => {
    if (status !== 'authenticated') return;
    const timer = setTimeout(() => {
      void loadAppointments();
    }, 250);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  /** Entrée depuis la fiche dossier : `/admin/rendez-vous?dossierId=…&openBooking=1` */
  useEffect(() => {
    if (status !== 'authenticated') return;
    const ur = (session?.user as any)?.role;
    if (ur !== 'admin' && ur !== 'superadmin') return;

    const dIdRaw = searchParams.get('dossierId');
    const openBk = searchParams.get('openBooking');
    if (!dIdRaw || openBk !== '1') return;

    let cancelled = false;
    (async () => {
      try {
        const res = await dossiersAPI.getDossierById(dIdRaw);
        const dossier = res.data?.dossier;
        if (cancelled) return;
        if (!res.data?.success || !dossier) {
          router.replace('/admin/rendez-vous', { scroll: false });
          return;
        }

        setAdminBookingError(null);
        setAdminBookingInformClient(true);
        setAdminBookingInformTeam(true);
        const dKey = String(dossier._id || dossier.id || dIdRaw);
        setAppointmentLinkedDossierId(dKey);

        const ref = dossier.numero || dossier.numeroDossier || '';
        const titre = dossier.titre || '';
        const descParts = [ref && `Réf. ${ref}`, titre && `« ${titre} »`].filter(Boolean);
        const description =
          descParts.length > 0
            ? `RDV concernant le dossier ${descParts.join(' - ')}`
            : `RDV concernant le dossier ${dKey}`;

        if (dossier.user && typeof dossier.user === 'object') {
          const u = dossier.user;
          setAdminBookingForm({
            forUserId: String(u._id || u.id || ''),
            nom: u.lastName || '',
            prenom: u.firstName || '',
            email: u.email || '',
            telephone: (u.phone || '').trim() || '-',
            date: getTodayDate(),
            heure: '',
            motif: 'premiere_demande_titre',
            description,
          });
        } else {
          setAdminBookingForm({
            forUserId: '',
            nom: dossier.clientNom || '',
            prenom: dossier.clientPrenom || '',
            email: dossier.clientEmail || '',
            telephone: (dossier.clientTelephone || '').trim() || '-',
            date: getTodayDate(),
            heure: '',
            motif: 'premiere_demande_titre',
            description,
          });
        }

        setShowAdminBookingModal(true);
        // Identité déjà fournie par le dossier : inutile de charger toute la liste des clients.
        setClientUsers([]);
        setLoadingClientUsers(false);

        router.replace('/admin/rendez-vous', { scroll: false });
      } catch {
        if (!cancelled) router.replace('/admin/rendez-vous', { scroll: false });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [status, session, router, searchParams]);

  /** Deep-link bannière : ouvrir le RDV exact (`?appointmentId=…`) */
  useEffect(() => {
    if (status !== 'authenticated' || isLoading) return;
    const appointmentId = searchParams.get('appointmentId')?.trim();
    if (!appointmentId || rendezVous.length === 0) return;
    if (appointmentDeepLinkRef.current === appointmentId) return;

    const match = rendezVous.find((rdv: any) => String(rdv._id || rdv.id) === appointmentId);
    if (!match) return;

    appointmentDeepLinkRef.current = appointmentId;
    const dateObj = match.date ? new Date(match.date) : new Date();
    const formattedDate = dateObj.toISOString().split('T')[0];
    setEditFormData({
      statut: match.statut || 'en_attente',
      date: formattedDate,
      heure: match.heure || '',
      motif: match.motif || '',
      description: match.description || '',
      notes: match.notes || '',
    });
    setEditingRdv(match);

    requestAnimationFrame(() => {
      document.getElementById(`appointment-${appointmentId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }, [status, isLoading, rendezVous, searchParams]);

  const loadAppointments = async () => {
    setIsLoading(true);
    setError(null);
    try {
      console.log('🔄 Chargement des rendez-vous admin...');
      const range = getDateRangeForFilter(filter);
      const response = await appointmentsAPI.getAllAppointments({
        includeArchived: 'true',
        ...(range || {}),
        ...(searchTerm.trim() ? { q: searchTerm.trim() } : {}),
      });
      console.log('✅ Réponse getAllAppointments:', response.data);
      
      if (response.data.success) {
        const appointments = response.data.data || response.data.appointments || [];
        setRendezVous(appointments);
      } else {
        const errorMessage = response.data.message || 'Erreur lors du chargement des rendez-vous';
        console.error('❌ Réponse non réussie:', errorMessage);
        setError(errorMessage);
      }
    } catch (err: any) {
      console.error('❌ Erreur lors du chargement des rendez-vous:', err);
      console.error('Détails complets:', {
        message: err.message,
        response: err.response?.data,
        status: err.response?.status,
        statusText: err.response?.statusText,
        config: err.config
      });
      
      // Gérer différents types d'erreurs
      let errorMessage = 'Erreur lors du chargement des rendez-vous';
      
      if (err.response) {
        // Erreur de réponse du serveur
        if (err.response.status === 404) {
          errorMessage = 'Route non trouvée. Vérifiez que le serveur backend est démarré et que la route /api/appointments/admin existe.';
        } else if (err.response.status === 403) {
          errorMessage = 'Accès refusé. Vous devez être administrateur pour accéder à cette page.';
        } else if (err.response.status === 401) {
          errorMessage = 'Non autorisé. Veuillez vous reconnecter.';
        } else {
          errorMessage = err.response.data?.message || `Erreur ${err.response.status}: ${err.response.statusText}`;
        }
      } else if (err.request) {
        // Erreur de connexion
        errorMessage = 'Impossible de contacter le serveur. Vérifiez que le serveur backend est démarré sur le port 3005.';
      } else {
        // Autre erreur
        errorMessage = err.message || errorMessage;
      }
      
      setError(errorMessage);
    } finally {
      setIsLoading(false);
    }
  };

  const closeAdminBookingModal = () => {
    if (adminBookingSubmitting) return;
    setShowAdminBookingModal(false);
    setAppointmentLinkedDossierId(null);
    setAdminBookingInformClient(true);
    setAdminBookingInformTeam(true);
  };

  const openAdminBookingModal = async () => {
    setAppointmentLinkedDossierId(null);
    setAdminBookingError(null);
    setAdminBookingInformClient(true);
    setAdminBookingInformTeam(true);
    setAdminBookingForm({
      forUserId: '',
      nom: '',
      prenom: '',
      email: '',
      telephone: '',
      date: getTodayDate(),
      heure: '',
      motif: 'premiere_demande_titre',
      description: '',
    });
    setShowAdminBookingModal(true);
    setLoadingClientUsers(true);
    try {
      const res = await userAPI.getAllUsers();
      const possibleUsers =
        (res.data && Array.isArray(res.data.users) && res.data.users) ||
        (res.data && res.data.data && Array.isArray(res.data.data.users) && res.data.data.users) ||
        (res.data && Array.isArray(res.data.data) && res.data.data) ||
        [];

      // Debug utile (l’UI n’est pas fonctionnelle si la liste est vide)
      console.log('🧪 admin rendez-vous - getAllUsers possibleUsers sample:', possibleUsers.slice(0, 5));

      const onlyActive = (u: any) => u && u.isActive !== false;

      const roleStr = (u: any) => String(u?.role || '').trim().toLowerCase();
      const clientsStrict = possibleUsers.filter((u: any) => onlyActive(u) && roleStr(u) === 'client');

      // Fallback : si jamais la DB renvoie des rôles différemment, éviter d’afficher uniquement “saisie manuelle”.
      const clientsFallback =
        clientsStrict.length > 0
          ? clientsStrict
          : possibleUsers.filter((u: any) => onlyActive(u) && !['admin', 'superadmin'].includes(roleStr(u)));

      if (!res.data?.success && possibleUsers.length === 0) setClientUsers([]);
      else setClientUsers(clientsFallback);
    } catch (e) {
      console.error(e);
      setClientUsers([]);
      setAdminBookingError('Impossible de charger la liste des clients.');
    } finally {
      setLoadingClientUsers(false);
    }
  };

  // Pré-remplissage robuste depuis le profil client :
  // - on remplit quand un client est sélectionné
  // - et uniquement les champs encore vides (pour ne pas écraser une saisie manuelle)
  useEffect(() => {
    if (!showAdminBookingModal) return;
    if (!adminBookingForm.forUserId) return;

    const selected = clientUsers.find((x) => String(x._id || x.id) === adminBookingForm.forUserId);
    if (!selected) return;

    const nextNom = selected.lastName || selected.nom || '';
    const nextPrenom = selected.firstName || selected.prenom || '';
    const nextEmail = selected.email || selected.clientEmail || '';
    const nextTel = selected.phone || selected.telephone || '';

    setAdminBookingForm((f) => ({
      ...f,
      nom: f.nom?.trim() ? f.nom : nextNom,
      prenom: f.prenom?.trim() ? f.prenom : nextPrenom,
      email: f.email?.trim() ? f.email : nextEmail,
      telephone: f.telephone?.trim() ? f.telephone : nextTel,
    }));
  }, [showAdminBookingModal, adminBookingForm.forUserId, clientUsers]);

  useEffect(() => {
    if (!showAdminBookingModal || !adminBookingForm.date) return;
    let cancelled = false;
    (async () => {
      setLoadingAdminSlots(true);
      const dateStr = adminBookingForm.date;
      try {
        const response = await creneauxAPI.getAvailableSlots(dateStr);
        if (cancelled) return;
        if (response.data.success) {
          let heures: string[] = response.data.heuresDisponibles || [];
          const maintenant = new Date();
          const dateAujourdhui = maintenant.toISOString().split('T')[0];
          if (dateStr === dateAujourdhui) {
            const hh = maintenant.getHours();
            const mm = maintenant.getMinutes();
            const cur = `${hh.toString().padStart(2, '0')}:${mm.toString().padStart(2, '0')}`;
            heures = heures.filter((h: string) => h > cur);
          }
          setAdminBookingSlots(heures.length > 0 ? heures : []);
        } else {
          setAdminBookingSlots(DEFAULT_RDV_HEURES);
        }
      } catch {
        if (cancelled) return;
        let heures = [...DEFAULT_RDV_HEURES];
        const maintenant = new Date();
        const dateAujourdhui = maintenant.toISOString().split('T')[0];
        if (dateStr === dateAujourdhui) {
          const hh = maintenant.getHours();
          const mm = maintenant.getMinutes();
          const cur = `${hh.toString().padStart(2, '0')}:${mm.toString().padStart(2, '0')}`;
          heures = heures.filter((h) => h > cur);
        }
        setAdminBookingSlots(heures);
      } finally {
        if (!cancelled) setLoadingAdminSlots(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [showAdminBookingModal, adminBookingForm.date]);

  const handleAdminBookingSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminBookingError(null);
    if (!adminBookingForm.nom.trim() || !adminBookingForm.email.trim() || !adminBookingForm.date || !adminBookingForm.heure) {
      setAdminBookingError('Le nom, l’email, la date et l’heure sont obligatoires.');
      return;
    }
    setAdminBookingSubmitting(true);
    try {
      const res = await appointmentsAPI.createAppointment({
        nom: adminBookingForm.nom.trim(),
        prenom: adminBookingForm.prenom.trim(),
        email: adminBookingForm.email.trim(),
        telephone: (adminBookingForm.telephone || '').trim() || '-',
        date: adminBookingForm.date,
        heure: adminBookingForm.heure,
        motif: adminBookingForm.motif,
        description: adminBookingForm.description.trim() || undefined,
        ...(adminBookingForm.forUserId ? { forUserId: adminBookingForm.forUserId } : {}),
        ...(appointmentLinkedDossierId ? { dossierId: appointmentLinkedDossierId } : {}),
        informClient: adminBookingInformClient,
        informTeam: adminBookingInformTeam,
      });
      if (res.data.success) {
        setShowAdminBookingModal(false);
        setAppointmentLinkedDossierId(null);
        setSuccess(res.data.message || 'Rendez-vous enregistré.');
        await loadAppointments();
      } else {
        setAdminBookingError(res.data.message || 'Erreur lors de la création.');
      }
    } catch (err: any) {
      setAdminBookingError(
        err.response?.data?.message || err.message || 'Erreur lors de la création du rendez-vous.'
      );
    } finally {
      setAdminBookingSubmitting(false);
    }
  };

  const handleCreateDossierFromAppointment = async (createDossier: boolean) => {
    if (!appointmentForDossier) return;

    setIsCreatingDossier(true);
    setError(null);
    setSuccess(null);
    
    try {
      // D'abord, marquer le rendez-vous comme effectué
      const updateResponse = await appointmentsAPI.updateAppointment(
        appointmentForDossier._id || appointmentForDossier.id,
        { effectue: true }
      );

      if (!updateResponse.data.success) {
        setError('Erreur lors de la mise à jour du rendez-vous');
        setIsCreatingDossier(false);
        return;
      }

      // Si on doit créer un dossier
      if (createDossier) {
        const dossierData: any = {
          titre: dossierFormData.titre || `Dossier suite au rendez-vous du ${new Date(appointmentForDossier.date).toLocaleDateString('fr-FR')}`,
          description: dossierFormData.description,
          categorie: dossierFormData.categorie,
          type: dossierFormData.type || '',
          statut: 'recu',
          priorite: dossierFormData.priorite,
          rendezVousId: appointmentForDossier._id || appointmentForDossier.id
        };

        // Si le rendez-vous a un utilisateur, utiliser son ID
        if (appointmentForDossier.user?._id || appointmentForDossier.user) {
          dossierData.userId = appointmentForDossier.user._id || appointmentForDossier.user;
        } else {
          // Sinon, utiliser les informations du rendez-vous
          dossierData.clientNom = appointmentForDossier.nom || '';
          dossierData.clientPrenom = appointmentForDossier.prenom || '';
          dossierData.clientEmail = appointmentForDossier.email || '';
          dossierData.clientTelephone = appointmentForDossier.telephone || '';
        }

        const dossierResponse = await dossiersAPI.createDossier(dossierData);
        
        if (dossierResponse.data.success) {
          setSuccess('Rendez-vous marqué comme effectué et dossier créé avec succès !');
          setTimeout(() => {
            setShowCreateDossierModal(false);
            setAppointmentForDossier(null);
            setDossierFormData({
              titre: '',
              description: '',
              categorie: 'autre',
              type: '',
              priorite: 'normale'
            });
            loadAppointments();
          }, 2000);
        } else {
          setError(dossierResponse.data.message || 'Erreur lors de la création du dossier');
        }
      } else {
        // Juste marquer comme effectué sans créer de dossier
        setSuccess('Rendez-vous marqué comme effectué avec succès !');
        setTimeout(() => {
          setShowCreateDossierModal(false);
          setAppointmentForDossier(null);
          setDossierFormData({
            titre: '',
            description: '',
            categorie: 'autre',
            type: '',
            priorite: 'normale'
          });
          loadAppointments();
        }, 2000);
      }
    } catch (err: any) {
      console.error('❌ Erreur:', err);
      setError(err.response?.data?.message || 'Erreur lors de l\'opération');
    } finally {
      setIsCreatingDossier(false);
    }
  };

  if (status === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary mx-auto mb-4"></div>
          <p className="text-muted-foreground">Chargement...</p>
        </div>
      </div>
    );
  }

  if (!session || ((session.user as any)?.role !== 'admin' && (session.user as any)?.role !== 'superadmin')) {
    return null;
  }

  /** Ouvert depuis une fiche dossier : pas de nouveau choix d’identité, seulement créneau + motif (+ notifications). */
  const compactDossierBooking = !!appointmentLinkedDossierId;

  // ---- Helpers calendrier ----
  const CAL_HOURS = ['07','08','09','10','11','12','13','14','15','16','17','18','19','20'];

  // Vérifie si la valeur heure est un créneau réel (format HH:MM)
  // Exclut les placeholders comme "A definir", "A definir", etc.
  function isValidHeure(h: string | null | undefined): boolean {
    if (!h) return false;
    return /^\d{1,2}:\d{2}$/.test(h.trim());
  }

  function getWeekOffsetForDate(date: Date): number {
    const today = new Date();
    const dow = (today.getDay() + 6) % 7;
    const thisMon = new Date(today);
    thisMon.setDate(today.getDate() - dow);
    thisMon.setHours(0, 0, 0, 0);
    const targetMon = new Date(date);
    const tdow = (targetMon.getDay() + 6) % 7;
    targetMon.setDate(targetMon.getDate() - tdow);
    targetMon.setHours(0, 0, 0, 0);
    return Math.round((targetMon.getTime() - thisMon.getTime()) / (7 * 24 * 3600 * 1000));
  }

  function handleStatusChipClick(key: string) {
    setStatusFilter(key as any);
    if (viewMode === 'calendar') {
      const matching = rendezVous.filter((rdv: any) => {
        if (key === 'all') return !rdv.archived;
        if (key === 'archived') return rdv.archived === true;
        if (key === 'termine') return isRdvTerminated(rdv);
        if (rdv.archived) return false;
        if (key === 'en_attente') return rdv.statut === 'en_attente';
        if (key === 'confirme') return rdv.statut === 'confirme' || rdv.statut === 'confirmé';
        return true;
      }).filter((rdv: any) => rdv.date);
      if (matching.length > 0) {
        const sorted = [...matching].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
        setCalWeekOffset(getWeekOffsetForDate(new Date(sorted[0].date)));
      }
    }
  }
  const CAL_JOURS_COURTS = ['Lun','Mar','Mer','Jeu','Ven','Sam','Dim'];
  const CAL_MOIS_COURTS = ['Janv','Fevr','Mars','Avr','Mai','Juin','Juil','Aout','Sept','Oct','Nov','Dec'];

  function getWeekDays(offset: number): Date[] {
    const today = new Date();
    const dow = (today.getDay() + 6) % 7; // lundi = 0
    const mon = new Date(today);
    mon.setDate(today.getDate() - dow + offset * 7);
    mon.setHours(0,0,0,0);
    return Array.from({length: 7}, (_, i) => {
      const d = new Date(mon);
      d.setDate(mon.getDate() + i);
      return d;
    });
  }

  function isSameDay(a: Date, b: Date) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  function getWeekNum(d: Date) {
    const jan1 = new Date(d.getFullYear(), 0, 1);
    return Math.ceil(((d.getTime() - jan1.getTime()) / 86400000 + (jan1.getDay() + 6) % 7 + 1) / 7);
  }

  const rdvStatusStyle = (statut: string, effectue: boolean) => {
    if (effectue || statut === 'termine' || statut === 'termine') return { border: 'border-l-gray-400', bg: 'bg-gray-50', badge: 'bg-gray-100 text-gray-700', label: 'Termine' };
    if (statut === 'confirme' || statut === 'confirmé') return { border: 'border-l-green-500', bg: 'bg-green-50/70', badge: 'bg-green-100 text-green-700', label: 'Confirme' };
    if (statut === 'annule' || statut === 'annulé') return { border: 'border-l-red-500', bg: 'bg-red-50/70', badge: 'bg-red-100 text-red-700', label: 'Annule' };
    return { border: 'border-l-orange-400', bg: 'bg-orange-50/70', badge: 'bg-orange-100 text-orange-700', label: 'Planifie' };
  };

  function getInitialsFromRdv(rdv: any) {
    const p = (rdv.prenom || '').charAt(0).toUpperCase();
    const n = (rdv.nom || '').charAt(0).toUpperCase();
    return (p + n) || '?';
  }

  const AVATAR_COLORS = [
    'bg-blue-100 text-blue-700','bg-purple-100 text-purple-700','bg-green-100 text-green-700',
    'bg-orange-100 text-orange-700','bg-pink-100 text-pink-700','bg-teal-100 text-teal-700',
  ];
  function avatarColor(str: string) {
    const h = (str || '').split('').reduce((a,c) => a + c.charCodeAt(0), 0);
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }

  const openEdit = (rdv: any) => {
    const dateObj = rdv.date ? new Date(rdv.date) : new Date();
    setEditFormData({
      statut: rdv.statut || 'en_attente',
      date: dateObj.toISOString().split('T')[0],
      heure: rdv.heure || '',
      motif: rdv.motif || '',
      description: rdv.description || '',
      notes: rdv.notes || '',
    });
    setEditingRdv(rdv);
  };

  return (
    <div className="min-h-screen bg-white">
      <main className="w-full px-4 sm:px-6 py-6">

        {/* HEADER */}
        <div className="flex items-start justify-between mb-6 gap-4">
          <div>
            <h1 className="text-2xl font-semibold text-gray-900">Rendez-vous</h1>
            <p className="text-sm text-gray-400 mt-0.5">Suivi des consultations du cabinet Ada Papers</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {/* Toggle vue */}
            <div className="flex items-center rounded-lg border border-gray-200 bg-white p-0.5 text-xs font-medium">
              <button
                onClick={() => setViewMode('calendar')}
                className={`px-3 py-1.5 rounded-md transition-colors ${viewMode === 'calendar' ? 'bg-gray-900 text-white' : 'text-gray-500 hover:text-gray-700'}`}
              >
                Semaine
              </button>
              <button
                onClick={() => setViewMode('list')}
                className={`px-3 py-1.5 rounded-md transition-colors ${viewMode === 'list' ? 'bg-gray-900 text-white' : 'text-gray-500 hover:text-gray-700'}`}
              >
                Liste
              </button>
            </div>
            <button
              type="button"
              onClick={openAdminBookingModal}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-orange-500 text-white text-sm font-medium hover:bg-orange-600 transition-colors shadow-sm"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M7 1v12M1 7h12" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
              Nouveau RDV
            </button>
          </div>
        </div>

        {/* STATS */}
        {!isLoading && (
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-3 mb-5">
            {[
              { key: 'all', label: 'Tous', count: rendezVous.filter((r:any) => !r.archived).length, bg: 'bg-gray-50 border-gray-200', text: 'text-gray-800' },
              { key: 'en_attente', label: 'En attente', count: rendezVous.filter((r:any) => !r.archived && r.statut === 'en_attente').length, bg: 'bg-amber-50 border-amber-200', text: 'text-amber-800' },
              { key: 'confirme', label: 'Confirmes', count: rendezVous.filter((r:any) => !r.archived && (r.statut === 'confirme' || r.statut === 'confirmé')).length, bg: 'bg-blue-50 border-blue-200', text: 'text-blue-800' },
              { key: 'termine', label: 'Termines', count: rendezVous.filter((r:any) => isRdvTerminated(r)).length, bg: 'bg-green-50 border-green-200', text: 'text-green-800' },
              { key: 'archived', label: 'Archives', count: rendezVous.filter((r:any) => r.archived === true).length, bg: 'bg-slate-50 border-slate-200', text: 'text-slate-700' },
            ].map(stat => (
              <button
                key={stat.key}
                type="button"
                onClick={() => handleStatusChipClick(stat.key)}
                className={`text-left rounded-xl border p-4 transition-all hover:shadow-sm ${stat.bg} ${statusFilter === stat.key ? 'ring-2 ring-offset-1 ring-orange-400' : ''}`}
              >
                <p className={`text-[11px] font-semibold uppercase tracking-wide mb-1 ${stat.text}`}>{stat.label}</p>
                <p className={`text-2xl font-bold ${stat.text}`}>{stat.count}</p>
              </button>
            ))}
          </div>
        )}

        {/* Barre de navigation semaine / recherche */}
        <div className="flex flex-wrap items-center gap-3 mb-4">
          {viewMode === 'calendar' ? (
            <div className="flex items-center gap-2">
              <button onClick={() => setCalWeekOffset(v => v - 1)} className="w-8 h-8 rounded-lg border border-gray-200 flex items-center justify-center text-gray-500 hover:bg-gray-50 transition-colors">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10 4l-4 4 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </button>
              <span className="text-sm font-semibold text-gray-800 min-w-[160px] text-center">
                {(() => {
                  const days = getWeekDays(calWeekOffset);
                  const mon = days[0]; const sun = days[6];
                  return `${CAL_MOIS_COURTS[mon.getMonth()]} ${mon.getFullYear()} — Sem. ${getWeekNum(mon)}`;
                })()}
              </span>
              <button onClick={() => setCalWeekOffset(v => v + 1)} className="w-8 h-8 rounded-lg border border-gray-200 flex items-center justify-center text-gray-500 hover:bg-gray-50 transition-colors">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </button>
              {calWeekOffset !== 0 && (
                <button onClick={() => setCalWeekOffset(0)} className="text-xs text-orange-500 hover:text-orange-700 font-medium px-2 py-1 rounded-md hover:bg-orange-50 transition-colors">
                  Aujourd'hui
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {['all','today','week','month'].map(p => (
                <button key={p} onClick={() => setFilter(p)} className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${filter === p ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}>
                  {p === 'all' ? 'Tous' : p === 'today' ? "Aujourd'hui" : p === 'week' ? 'Cette semaine' : 'Ce mois'}
                </button>
              ))}
            </div>
          )}
          <div className="flex-1 min-w-[180px]">
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Rechercher..."
              className="w-full rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-orange-400/40 focus:border-orange-400"
            />
          </div>
          <button onClick={loadAppointments} className="w-8 h-8 rounded-lg border border-gray-200 flex items-center justify-center text-gray-400 hover:bg-gray-50 transition-colors" title="Actualiser">
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M1.5 7A5.5 5.5 0 1012 5M12 2v3H9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"/></svg>
          </button>
        </div>

        {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-600">{error}</div>}
        {success && <div className="mb-4 p-3 bg-green-50 border border-green-200 rounded-lg text-sm text-green-700">{success}</div>}

        {isLoading ? (
          <div className="text-center py-20">
            <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-orange-500 mx-auto mb-3"/>
            <p className="text-gray-400 text-sm">Chargement...</p>
          </div>
        ) : (() => {
          const filteredByStatus = rendezVous.filter((rdv: any) => {
            const statut = rdv.statut || 'en_attente';
            if (statusFilter === 'all') return !rdv.archived;
            if (statusFilter === 'archived') return rdv.archived === true;
            if (statusFilter === 'termine') return isRdvTerminated(rdv);
            if (rdv.archived) return false;
            if (statusFilter === 'en_attente') return statut === 'en_attente';
            if (statusFilter === 'confirme') return statut === 'confirme' || statut === 'confirmé';
            if (statusFilter === 'annule') return statut === 'annule' || statut === 'annulé';
            return true;
          });

          if (viewMode === 'calendar') {
            const weekDays = getWeekDays(calWeekOffset);
            const today = new Date(); today.setHours(0,0,0,0);
            const rdvHorsSemaine = filteredByStatus.filter((rdv: any) => {
              if (!rdv.date) return false;
              const rd = new Date(rdv.date);
              return !weekDays.some(d => isSameDay(rd, d));
            });
            return (
              <>
              <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
                {/* Entetes jours */}
                <div className="grid border-b border-gray-200" style={{ gridTemplateColumns: '64px repeat(7, 1fr)' }}>
                  <div className="border-r border-gray-100" />
                  {weekDays.map((day, i) => {
                    const isToday = isSameDay(day, today);
                    return (
                      <div key={i} className={`text-center py-3 border-r border-gray-100 last:border-r-0 ${isToday ? 'bg-orange-50' : ''}`}>
                        <p className={`text-[11px] font-semibold uppercase tracking-wide ${isToday ? 'text-orange-500' : 'text-gray-400'}`}>{CAL_JOURS_COURTS[i]}</p>
                        <p className={`text-lg font-bold mt-0.5 ${isToday ? 'text-orange-500' : 'text-gray-800'}`}>{day.getDate()}</p>
                      </div>
                    );
                  })}
                </div>

                {/* RDVs sans heure ou sans date - affiches au-dessus de la grille */}
                {(() => {
                  const noHourRdvs = filteredByStatus.filter((rdv: any) => {
                    if (isValidHeure(rdv.heure)) return false;
                    return true;
                  });
                  if (!noHourRdvs.length) return null;
                  return (
                    <div className="border-b border-amber-100 bg-amber-50/60 px-3 py-2.5">
                      <p className="text-[10px] text-amber-700 font-semibold uppercase tracking-wide mb-2">
                        {noHourRdvs.filter((r: any) => !r.date).length > 0 ? 'Non planifies' : 'Sans heure precise'}
                        <span className="ml-1.5 font-bold text-amber-800">({noHourRdvs.length})</span>
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {noHourRdvs.map((rdv: any) => {
                          const style = rdvStatusStyle(rdv.statut, rdv.effectue);
                          const avColor = avatarColor((rdv.prenom || '') + (rdv.nom || ''));
                          const dateLabel = rdv.date
                            ? new Date(rdv.date).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })
                            : 'Pas de date';
                          const heureLabel = rdv.heure && !isValidHeure(rdv.heure) ? rdv.heure : '';
                          return (
                            <div
                              key={rdv._id || rdv.id}
                              onClick={() => setCalPopupRdv(rdv)}
                              className={`flex items-center gap-2 rounded-lg border-l-4 ${style.border} bg-white px-3 py-2 cursor-pointer hover:shadow-sm transition-shadow max-w-xs`}
                            >
                              <span className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${avColor}`}>{getInitialsFromRdv(rdv)}</span>
                              <div className="min-w-0">
                                <p className="text-xs font-semibold text-gray-800 truncate">{`${rdv.prenom || ''} ${rdv.nom || ''}`.trim() || 'Client'}</p>
                                <p className="text-[10px] text-gray-400">{dateLabel}{heureLabel ? ` — ${heureLabel}` : ''}</p>
                              </div>
                              <span className={`shrink-0 text-[9px] font-semibold rounded-full px-1.5 py-0.5 ${style.badge}`}>{style.label}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {/* Grille heures */}
                <div className="overflow-y-auto max-h-[calc(100dvh-380px)]">
                  {CAL_HOURS.map(hour => (
                    <div key={hour} className="grid border-b border-gray-50 last:border-b-0 min-h-[72px]" style={{ gridTemplateColumns: '64px repeat(7, 1fr)' }}>
                      <div className="border-r border-gray-100 flex items-start justify-end pr-3 pt-2.5">
                        <span className="text-[11px] text-gray-400 font-medium">{hour}h</span>
                      </div>
                      {weekDays.map((day, di) => {
                        const isToday = isSameDay(day, today);
                        const cellRdvs = filteredByStatus.filter((rdv: any) => {
                          const rd = rdv.date ? new Date(rdv.date) : null;
                          if (!rd) return false;
                          if (!isSameDay(rd, day)) return false;
                          if (!isValidHeure(rdv.heure)) return false;
                          const h = rdv.heure.trim().split(':')[0].padStart(2, '0');
                          return h === hour;
                        });
                        return (
                          <div key={di} className={`border-r border-gray-100 last:border-r-0 p-1 ${isToday ? 'bg-orange-50/30' : ''}`}>
                            {cellRdvs.map((rdv: any) => {
                              const style = rdvStatusStyle(rdv.statut, rdv.effectue);
                              const initials = getInitialsFromRdv(rdv);
                              const avColor = avatarColor((rdv.prenom || '') + (rdv.nom || ''));
                              return (
                                <div
                                  key={rdv._id || rdv.id}
                                  onClick={() => setCalPopupRdv(rdv)}
                                  className={`rounded-lg border-l-4 ${style.border} ${style.bg} px-2 py-1.5 mb-1 cursor-pointer hover:shadow-sm transition-shadow text-left w-full`}
                                >
                                  <p className="text-[10px] text-gray-500 font-medium">{rdv.heure ? rdv.heure.substring(0,5) : ''}</p>
                                  <div className="flex items-center gap-1.5 mt-0.5">
                                    <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-bold shrink-0 ${avColor}`}>{initials}</span>
                                    <p className="text-xs font-semibold text-gray-800 truncate">{`${rdv.prenom || ''} ${rdv.nom || ''}`.trim() || 'Client'}</p>
                                  </div>
                                  <p className="text-[10px] text-gray-500 truncate mt-0.5 leading-tight">{rdv.motif || ''}</p>
                                  <span className={`inline-block text-[9px] font-semibold rounded-full px-1.5 py-0.5 mt-1 ${style.badge}`}>{style.label}</span>
                                </div>
                              );
                            })}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>

              </div>

              {/* Banniere RDV hors semaine */}
              {rdvHorsSemaine.length > 0 && (
                <div className="mt-3 flex items-center gap-3 rounded-lg border border-orange-200 bg-orange-50 px-4 py-2.5 text-sm text-orange-700">
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.5"/><path d="M8 5v3.5l2 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
                  <span>{rdvHorsSemaine.length} rendez-vous hors de la semaine visible.</span>
                  <button
                    className="ml-auto text-xs font-semibold underline hover:text-orange-900"
                    onClick={() => {
                      const sorted = [...rdvHorsSemaine].sort((a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime());
                      setCalWeekOffset(getWeekOffsetForDate(new Date(sorted[0].date)));
                    }}
                  >
                    Aller au plus proche
                  </button>
                </div>
              )}
              {/* Mini-popup actions RDV calendrier */}
              {calPopupRdv && (
                <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setCalPopupRdv(null)}>
                  <div className="bg-white rounded-xl shadow-xl p-5 max-w-sm w-full" onClick={(e) => e.stopPropagation()}>
                    {(() => {
                      const r = calPopupRdv;
                      const s = r.statut || 'en_attente';
                      const style = rdvStatusStyle(s, r.effectue);
                      const dateStr = r.date ? new Date(r.date).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }) : '';
                      return (
                        <>
                          <div className="flex items-start gap-3 mb-4">
                            <span className={`w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold shrink-0 ${avatarColor((r.prenom||'')+(r.nom||''))}`}>{getInitialsFromRdv(r)}</span>
                            <div className="flex-1 min-w-0">
                              <p className="font-semibold text-gray-900">{`${r.prenom||''} ${r.nom||''}`.trim() || 'Client'}</p>
                              <p className="text-xs text-gray-500">{dateStr}{r.heure ? ` a ${r.heure.substring(0,5)}` : ''}</p>
                              {r.motif && <p className="text-xs text-gray-400 mt-0.5 truncate">{r.motif}</p>}
                            </div>
                            <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${style.badge}`}>{style.label}</span>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {s === 'en_attente' && (
                              <>
                                <button className="flex-1 text-sm px-3 py-1.5 rounded-lg border border-green-200 text-green-700 hover:bg-green-50 font-medium transition-colors" onClick={async () => { try { await appointmentsAPI.updateAppointment(r._id||r.id, { statut: 'confirme' }); await loadAppointments(); setCalPopupRdv(null); } catch {} }}>Confirmer</button>
                                <button className="flex-1 text-sm px-3 py-1.5 rounded-lg border border-red-200 text-red-700 hover:bg-red-50 font-medium transition-colors" onClick={async () => { try { await appointmentsAPI.updateAppointment(r._id||r.id, { statut: 'annule' }); await loadAppointments(); setCalPopupRdv(null); } catch {} }}>Refuser</button>
                              </>
                            )}
                            {s === 'confirme' && (
                              <button className="flex-1 text-sm px-3 py-1.5 rounded-lg border border-gray-200 text-gray-700 hover:bg-gray-50 font-medium transition-colors" onClick={async () => { try { await appointmentsAPI.updateAppointment(r._id||r.id, { statut: 'termine' }); await loadAppointments(); setCalPopupRdv(null); } catch {} }}>Marquer termine</button>
                            )}
                            <button className="text-sm px-3 py-1.5 rounded-lg border border-orange-200 text-orange-700 hover:bg-orange-50 font-medium transition-colors" onClick={() => { setCalPopupRdv(null); openEdit(calPopupRdv); }}>Modifier</button>
                            <button className="text-sm px-3 py-1.5 rounded-lg border border-gray-100 text-gray-400 hover:bg-gray-50 transition-colors" onClick={() => setCalPopupRdv(null)}>Fermer</button>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </div>
              )}
              </>
            );
          }

          // ---- Vue liste ----
          if (filteredByStatus.length === 0) {
            return (
              <div className="text-center py-16 bg-white rounded-xl border border-gray-200">
                <p className="text-gray-400 text-sm mb-3">Aucun rendez-vous pour ce filtre.</p>
                <button type="button" onClick={() => setStatusFilter('all')} className="inline-flex items-center px-3 py-1.5 rounded-md text-xs font-medium bg-orange-500 text-white hover:bg-orange-600">
                  Reinitialiser
                </button>
              </div>
            );
          }

          return (
            <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
              {filteredByStatus.map((rdv: any) => {
                const clientName = `${rdv.prenom || ''} ${rdv.nom || ''}`.trim() || 'Client';
                const dateObj = rdv.date ? new Date(rdv.date) : null;
                const statut = rdv.statut || 'en_attente';
                const terminated = isRdvTerminated(rdv);
                const style = rdvStatusStyle(statut, rdv.effectue || terminated);
                const avColor = avatarColor((rdv.prenom || '') + (rdv.nom || ''));
                const initials = getInitialsFromRdv(rdv);
                const sla = getRdvSlaInfo(rdv);
                let isPast = false;
                if (dateObj && rdv.heure) {
                  const dt = new Date(dateObj);
                  const [hh, mm] = rdv.heure.split(':').map(Number);
                  dt.setHours(hh || 0, mm || 0, 0, 0);
                  isPast = dt < new Date();
                } else if (dateObj) {
                  const de = new Date(dateObj); de.setHours(23,59,59,999);
                  isPast = de < new Date();
                }

                return (
                  <div
                    id={`appointment-${rdv._id || rdv.id}`}
                    key={rdv._id || rdv.id}
                    className={`rounded-xl bg-white border border-gray-200 p-4 hover:shadow-md transition-all hover:-translate-y-0.5 ${rdv.archived ? 'opacity-70' : ''}`}
                  >
                    <div className="flex items-start gap-3 mb-3">
                      <span className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold shrink-0 ${avColor}`}>{initials}</span>
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold text-gray-900 text-sm truncate">{clientName}</p>
                        <p className="text-xs text-gray-500 truncate">{rdv.motif || 'Rendez-vous'}</p>
                      </div>
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        {sla && <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${sla.classes}`}>{sla.label}</span>}
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${style.badge}`}>{style.label}</span>
                        {rdv.archived && <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">Archive</span>}
                        {isPast && !rdv.effectue && statut !== 'annule' && statut !== 'annulé' && !rdv.archived && (
                          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-red-100 text-red-700">Depasse</span>
                        )}
                      </div>
                    </div>

                    <div className="space-y-1.5 mb-3">
                      {dateObj && (
                        <div className="flex items-center gap-2 text-xs text-gray-600">
                          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true" className="text-gray-400 shrink-0"><rect x="1" y="2.5" width="12" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.3"/><path d="M4.5 1v3M9.5 1v3M1 6.5h12" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"/></svg>
                          <span>{dateObj.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}{rdv.heure ? ` a ${rdv.heure.substring(0,5)}` : ''}</span>
                        </div>
                      )}
                      {rdv.telephone && (
                        <div className="flex items-center gap-2 text-xs text-gray-600">
                          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden="true" className="text-gray-400 shrink-0"><path d="M2 2.5A1.5 1.5 0 013.5 1h1a1 1 0 011 1v2a1 1 0 01-1 1H3.5A6.5 6.5 0 0010 11.5V10a1 1 0 011-1h2a1 1 0 011 1v1A1.5 1.5 0 0112.5 12C7.253 12 2 6.747 2 1.5V2.5z" stroke="currentColor" strokeWidth="1.2"/></svg>
                          <span>{rdv.telephone}</span>
                        </div>
                      )}
                      {rdv.description && <p className="text-[11px] text-gray-400 line-clamp-2 leading-snug">{rdv.description}</p>}
                    </div>

                    <div className="pt-3 border-t border-gray-100 flex flex-wrap gap-1.5 justify-end">
                      {!rdv.effectue && statut !== 'annule' && statut !== 'annulé' && (
                        <button className="text-xs px-2.5 py-1 rounded-md border border-green-200 text-green-700 hover:bg-green-50 transition-colors" onClick={() => { setAppointmentForDossier(rdv); setDossierFormData({ titre: `Dossier suite au RDV du ${new Date(rdv.date).toLocaleDateString('fr-FR')}`, description: `RDV du ${new Date(rdv.date).toLocaleDateString('fr-FR')} a ${rdv.heure}. Motif: ${rdv.motif || 'N/A'}`, categorie: 'autre', type: '', priorite: 'normale' }); setShowCreateDossierModal(true); }}>
                          Effectue
                        </button>
                      )}
                      {statut === 'en_attente' && (
                        <>
                          <button className="text-xs px-2.5 py-1 rounded-md border border-green-200 text-green-700 hover:bg-green-50 transition-colors" onClick={async () => { try { await appointmentsAPI.updateAppointment(rdv._id || rdv.id, { statut: 'confirme' }); await loadAppointments(); } catch {} }}>Confirmer</button>
                          <button className="text-xs px-2.5 py-1 rounded-md border border-red-200 text-red-700 hover:bg-red-50 transition-colors" onClick={async () => { try { await appointmentsAPI.updateAppointment(rdv._id || rdv.id, { statut: 'annule' }); await loadAppointments(); } catch {} }}>Refuser</button>
                        </>
                      )}
                      <button className="text-xs px-2.5 py-1 rounded-md border border-gray-200 text-gray-600 hover:bg-gray-50 transition-colors" onClick={() => openEdit(rdv)}>Modifier</button>
                      {!rdv.archived ? (
                        <button className="text-xs px-2.5 py-1 rounded-md border border-gray-200 text-gray-600 hover:bg-gray-50 transition-colors" onClick={async () => { try { await appointmentsAPI.archiveAppointment(rdv._id || rdv.id, true); await loadAppointments(); } catch {} }}>Archiver</button>
                      ) : (
                        <>
                          <button className="text-xs px-2.5 py-1 rounded-md border border-blue-200 text-blue-700 hover:bg-blue-50 transition-colors" onClick={async () => { try { await appointmentsAPI.archiveAppointment(rdv._id || rdv.id, false); await loadAppointments(); } catch {} }}>Desarchiver</button>
                          <button className="text-xs px-2.5 py-1 rounded-md border border-red-200 text-red-700 hover:bg-red-50 transition-colors" disabled={deletingAppointmentId === (rdv._id || rdv.id)} onClick={async () => { const id = rdv._id || rdv.id; setDeletingAppointmentId(id); try { await appointmentsAPI.deleteAppointment(id); await loadAppointments(); } catch {} finally { setDeletingAppointmentId(null); } }}>{deletingAppointmentId === (rdv._id || rdv.id) ? '...' : 'Supprimer'}</button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })()}

        {!isLoading && rendezVous.length > 0 && (
          <div className="mt-4 text-xs text-gray-400">
            {rendezVous.length} rendez-vous au total
          </div>
        )}
      </main>

      {/* Modal : créer un rendez-vous */}
      {showAdminBookingModal && (
        <div
          className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4"
          onClick={() => !adminBookingSubmitting && closeAdminBookingModal()}
        >
          <div
            className="bg-white rounded-xl shadow-xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-5 sm:p-6 relative"
            onClick={(ev) => ev.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-2 mb-4">
              <div>
                <h3 className="text-lg font-bold">Nouveau rendez-vous</h3>
                <p className="text-xs text-muted-foreground mt-1">
                  {compactDossierBooking
                    ? 'Le client est déjà identifié via le dossier. Indiquez la date, l’heure et le motif. Le rendez-vous est enregistré en attente de validation.'
                    : 'Le rendez-vous est enregistré comme une demande (statut en attente). Choisissez un client inscrit pour lier le RDV à son espace, ou saisissez les coordonnées manuellement.'}
                </p>
              </div>
              <button
                type="button"
                className="text-gray-400 hover:text-gray-700 text-xl leading-none p-1"
                disabled={adminBookingSubmitting}
                onClick={closeAdminBookingModal}
                aria-label="Fermer"
              >
                ×
              </button>
            </div>

            {adminBookingError && (
              <div className="mb-3 p-2 rounded-md bg-red-50 border border-red-200 text-sm text-red-700">
                {adminBookingError}
              </div>
            )}

            {appointmentLinkedDossierId && (
              <div className="mb-3 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs sm:text-sm text-foreground leading-snug">
                <span className="font-semibold">Lien dossier :</span> ce rendez-vous sera rattaché au dossier
                après validation.
                <button
                  type="button"
                  className="block mt-1.5 underline text-primary font-medium"
                  disabled={adminBookingSubmitting}
                  onClick={() => setAppointmentLinkedDossierId(null)}
                >
                  Ne pas lier ce rendez-vous au dossier
                </button>
              </div>
            )}

            <form onSubmit={handleAdminBookingSubmit} className="space-y-3">
              {compactDossierBooking ? (
                <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-sm">
                  <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1.5">
                    Client
                  </p>
                  <p className="font-medium text-foreground">
                    {[adminBookingForm.prenom, adminBookingForm.nom].filter(Boolean).join(' ') || '-'}
                  </p>
                  <p className="text-xs text-muted-foreground mt-1 break-all">{adminBookingForm.email || '-'}</p>
                  {adminBookingForm.telephone && adminBookingForm.telephone !== '-' && (
                    <p className="text-xs text-muted-foreground mt-0.5">{adminBookingForm.telephone}</p>
                  )}
                  {adminBookingForm.forUserId ? (
                    <p className="text-[11px] text-muted-foreground mt-1.5">Compte client lié (espace connecté).</p>
                  ) : (
                    <p className="text-[11px] text-muted-foreground mt-1.5">Dossier sans compte - coordonnées issues de la fiche.</p>
                  )}
                </div>
              ) : (
                <>
                  <div>
                    <Label htmlFor="admin-rdv-client">Client inscrit (optionnel)</Label>
                    <select
                      id="admin-rdv-client"
                      className="mt-1 flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      disabled={loadingClientUsers || adminBookingSubmitting}
                      value={adminBookingForm.forUserId}
                      onChange={(e) => {
                        const id = e.target.value;
                        if (!id) {
                          setAdminBookingForm((f) => ({
                            ...f,
                            forUserId: '',
                            nom: '',
                            prenom: '',
                            email: '',
                            telephone: '',
                          }));
                          return;
                        }
                        const u = clientUsers.find((x) => String(x._id || x.id) === id);
                        if (!u) return;
                        const nomValue = u.lastName || u.nom || u.last_name || '';
                        const prenomValue = u.firstName || u.prenom || u.first_name || '';
                        const emailValue = u.email || u.clientEmail || u.mail || '';
                        const telValue = u.phone || u.telephone || u.tel || '';
                        setAdminBookingForm((f) => ({
                          ...f,
                          forUserId: id,
                          nom: nomValue,
                          prenom: prenomValue,
                          email: emailValue,
                          telephone: telValue,
                        }));
                      }}
                    >
                      <option value="">- Saisie manuelle (sans compte) -</option>
                      {clientUsers.map((u) => (
                        <option key={String(u._id || u.id)} value={String(u._id || u.id)}>
                          {`${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email} · {u.email}
                        </option>
                      ))}
                    </select>
                    {loadingClientUsers && (
                      <p className="text-[11px] text-muted-foreground mt-1">Chargement des clients…</p>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <Label htmlFor="admin-rdv-nom">Nom *</Label>
                      <Input
                        id="admin-rdv-nom"
                        value={adminBookingForm.nom}
                        onChange={(e) => setAdminBookingForm({ ...adminBookingForm, nom: e.target.value })}
                        disabled={adminBookingSubmitting}
                        required
                        className="mt-1"
                      />
                    </div>
                    <div>
                      <Label htmlFor="admin-rdv-prenom">Prénom</Label>
                      <Input
                        id="admin-rdv-prenom"
                        value={adminBookingForm.prenom}
                        onChange={(e) => setAdminBookingForm({ ...adminBookingForm, prenom: e.target.value })}
                        disabled={adminBookingSubmitting}
                        className="mt-1"
                      />
                    </div>
                  </div>

                  <div>
                    <Label htmlFor="admin-rdv-email">Email *</Label>
                    <Input
                      id="admin-rdv-email"
                      type="email"
                      value={adminBookingForm.email}
                      onChange={(e) => setAdminBookingForm({ ...adminBookingForm, email: e.target.value })}
                      disabled={adminBookingSubmitting}
                      required
                      className="mt-1"
                    />
                  </div>

                  <div>
                    <Label htmlFor="admin-rdv-tel">Téléphone</Label>
                    <Input
                      id="admin-rdv-tel"
                      type="tel"
                      value={adminBookingForm.telephone}
                      onChange={(e) => setAdminBookingForm({ ...adminBookingForm, telephone: e.target.value })}
                      disabled={adminBookingSubmitting}
                      className="mt-1"
                      placeholder="Facultatif (- si vide)"
                    />
                  </div>
                </>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="admin-rdv-date">Date *</Label>
                  <Input
                    id="admin-rdv-date"
                    type="date"
                    value={adminBookingForm.date}
                    min={getTodayDate()}
                    onChange={(e) =>
                      setAdminBookingForm({ ...adminBookingForm, date: e.target.value, heure: '' })
                    }
                    disabled={adminBookingSubmitting}
                    required
                    className="mt-1"
                  />
                </div>
                <div>
                  <Label htmlFor="admin-rdv-heure">Heure *</Label>
                  <select
                    id="admin-rdv-heure"
                    className="mt-1 flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                    value={adminBookingForm.heure}
                    onChange={(e) => setAdminBookingForm({ ...adminBookingForm, heure: e.target.value })}
                    required
                    disabled={adminBookingSubmitting || loadingAdminSlots || !adminBookingForm.date}
                  >
                    <option value="">
                      {loadingAdminSlots ? 'Chargement…' : adminBookingSlots.length === 0 ? 'Aucun créneau' : 'Choisir'}
                    </option>
                    {adminBookingSlots.map((h) => (
                      <option key={h} value={h}>
                        {h}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <Label htmlFor="admin-rdv-motif">Motif *</Label>
                <select
                  id="admin-rdv-motif"
                  className="mt-1 flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                  value={adminBookingForm.motif}
                  onChange={(e) => setAdminBookingForm({ ...adminBookingForm, motif: e.target.value })}
                  required
                  disabled={adminBookingSubmitting}
                >
                  {RDV_MOTIFS_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <Label htmlFor="admin-rdv-desc">Précisions (optionnel)</Label>
                <Textarea
                  id="admin-rdv-desc"
                  rows={3}
                  value={adminBookingForm.description}
                  onChange={(e) =>
                    setAdminBookingForm({ ...adminBookingForm, description: e.target.value.slice(0, 500) })
                  }
                  disabled={adminBookingSubmitting}
                  className="mt-1 text-sm"
                  maxLength={500}
                />
              </div>

              <fieldset className="rounded-lg border border-border px-3 py-2.5 space-y-2">
                <legend className="text-xs font-semibold text-foreground px-1">Notifications</legend>
                <label className="flex items-start gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 rounded border-input"
                    checked={adminBookingInformTeam}
                    onChange={(e) => setAdminBookingInformTeam(e.target.checked)}
                    disabled={adminBookingSubmitting}
                  />
                  <span>
                    <span className="font-medium">Informer l'équipe</span>
                    <span className="block text-xs text-muted-foreground">
                      Notifications dans l'application et e-mails aux administrateurs.
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 rounded border-input"
                    checked={adminBookingInformClient}
                    onChange={(e) => setAdminBookingInformClient(e.target.checked)}
                    disabled={adminBookingSubmitting}
                  />
                  <span>
                    <span className="font-medium">Informer le client</span>
                    <span className="block text-xs text-muted-foreground">
                      {adminBookingForm.forUserId
                        ? 'E-mail « Rendez-vous enregistré », notification in-app, push navigateur (si configuré), et SMS pour un numéro français (+33) issu du profil.'
                        : 'E-mail accusé réception pour la demande ; notification par SMS réservée aux numéros français (+33) saisis lorsque création par un administrateur.'}
                    </span>
                  </span>
                </label>
              </fieldset>

              <div className="flex flex-col-reverse sm:flex-row gap-2 justify-end pt-2 border-t">
                <Button
                  type="button"
                  variant="outline"
                  className="w-full sm:w-auto"
                  disabled={adminBookingSubmitting}
                  onClick={closeAdminBookingModal}
                >
                  Annuler
                </Button>
                <Button type="submit" className="w-full sm:w-auto" disabled={adminBookingSubmitting}>
                  {adminBookingSubmitting ? 'Enregistrement…' : 'Enregistrer le rendez-vous'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal de modification */}
      {editingRdv && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg p-6 max-w-2xl w-full mx-4 max-h-[90vh] overflow-y-auto">
            <h3 className="text-xl font-bold mb-4">Modifier le rendez-vous</h3>
            <p className="text-sm text-muted-foreground mb-4">
              Client: <strong>{editingRdv.prenom} {editingRdv.nom}</strong> ({editingRdv.email})
            </p>

            <form onSubmit={async (e) => {
              e.preventDefault();
              setIsSubmitting(true);
              setError(null);
              
              try {
                const updateData: any = {};
                if (editFormData.statut) updateData.statut = editFormData.statut;
                if (editFormData.date) updateData.date = editFormData.date;
                if (editFormData.heure) updateData.heure = editFormData.heure;
                if (editFormData.motif) updateData.motif = editFormData.motif;
                if (editFormData.description !== undefined) updateData.description = editFormData.description;
                if (editFormData.notes !== undefined) updateData.notes = editFormData.notes;

                const response = await appointmentsAPI.updateAppointment(editingRdv._id || editingRdv.id, updateData);
                
                if (response.data.success) {
                  setEditingRdv(null);
                  await loadAppointments();
                } else {
                  setError(response.data.message || 'Erreur lors de la modification');
                }
              } catch (err: any) {
                console.error('Erreur lors de la modification:', err);
                setError(err.response?.data?.message || 'Erreur lors de la modification du rendez-vous');
              } finally {
                setIsSubmitting(false);
              }
            }} className="space-y-4">
              {/* Statut */}
              <div>
                <Label htmlFor="editStatut">Statut</Label>
                <select
                  id="editStatut"
                  value={editFormData.statut}
                  onChange={(e) => setEditFormData({ ...editFormData, statut: e.target.value })}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm mt-1"
                >
                  <option value="en_attente">En attente</option>
                  <option value="confirme">Confirmé</option>
                  <option value="annule">Annulé</option>
                  <option value="termine">Terminé</option>
                </select>
              </div>

              {/* Date et Heure */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <Label htmlFor="editDate">Date</Label>
                  <Input
                    id="editDate"
                    type="date"
                    value={editFormData.date}
                    onChange={(e) => setEditFormData({ ...editFormData, date: e.target.value })}
                    className="mt-1"
                  />
                </div>
                <div>
                  <Label htmlFor="editHeure">Heure</Label>
                  <Input
                    id="editHeure"
                    type="time"
                    value={editFormData.heure}
                    onChange={(e) => setEditFormData({ ...editFormData, heure: e.target.value })}
                    className="mt-1"
                  />
                </div>
              </div>

              {/* Motif */}
              <div>
                <Label htmlFor="editMotif">Motif</Label>
                <select
                  id="editMotif"
                  value={editFormData.motif}
                  onChange={(e) => setEditFormData({ ...editFormData, motif: e.target.value })}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm mt-1"
                >
                  <option value="">Sélectionner un motif</option>
                  <option value="Consultation">Consultation</option>
                  <option value="Dossier administratif">Dossier administratif</option>
                  <option value="Suivi de dossier">Suivi de dossier</option>
                  <option value="Autre">Autre</option>
                </select>
              </div>

              {/* Description */}
              <div>
                <Label htmlFor="editDescription">Description</Label>
                <Textarea
                  id="editDescription"
                  value={editFormData.description}
                  onChange={(e) => setEditFormData({ ...editFormData, description: e.target.value })}
                  placeholder="Description du rendez-vous (max 500 caractères)"
                  maxLength={500}
                  className="mt-1"
                />
                <p className="text-xs text-muted-foreground mt-1">
                  {editFormData.description.length}/500 caractères
                </p>
              </div>

              {/* Notes administratives */}
              <div>
                <Label htmlFor="editNotes">Notes administratives</Label>
                <Textarea
                  id="editNotes"
                  value={editFormData.notes}
                  onChange={(e) => setEditFormData({ ...editFormData, notes: e.target.value })}
                  placeholder="Notes internes (non visibles par le client)"
                  className="mt-1"
                />
              </div>

              {error && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-md">
                  <p className="text-sm text-red-600">{error}</p>
                </div>
              )}

              <div className="flex gap-3 justify-end pt-4">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setEditingRdv(null);
                    setError(null);
                  }}
                  disabled={isSubmitting}
                >
                  Annuler
                </Button>
                <Button
                  type="submit"
                  disabled={isSubmitting}
                >
                  {isSubmitting ? 'Enregistrement...' : 'Enregistrer les modifications'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal de création de dossier depuis un rendez-vous */}
      {showCreateDossierModal && appointmentForDossier && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-md p-4" onClick={() => {
          if (!isCreatingDossier) {
            setShowCreateDossierModal(false);
            setAppointmentForDossier(null);
          }
        }}>
          <div 
            className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-y-auto mx-4 p-6 animate-in fade-in zoom-in duration-300"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-6">
              <div>
                <h2 className="text-2xl font-bold text-foreground">Rendez-vous effectué</h2>
                <p className="text-sm text-muted-foreground mt-1">
                  Souhaitez-vous ouvrir un dossier pour ce client ?
                </p>
              </div>
              <button
                onClick={() => {
                  if (!isCreatingDossier) {
                    setShowCreateDossierModal(false);
                    setAppointmentForDossier(null);
                  }
                }}
                disabled={isCreatingDossier}
                className="text-gray-400 hover:text-gray-600 disabled:opacity-50"
              >
                ✕
              </button>
            </div>

            {error && (
              <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-md">
                <p className="text-sm text-red-600">{error}</p>
              </div>
            )}

            {success && (
              <Toast
                message={success}
                visible={!!success}
                onClose={() => setSuccess(null)}
              />
            )}

            <div className="mb-6 p-4 bg-blue-50 rounded-lg border border-blue-200">
              <h3 className="font-semibold text-sm mb-2">Informations du client :</h3>
              <div className="text-sm space-y-1">
                <p><strong>Nom :</strong> {appointmentForDossier.prenom || ''} {appointmentForDossier.nom || ''}</p>
                <p><strong>Email :</strong> {appointmentForDossier.email || 'Non renseigné'}</p>
                <p><strong>Téléphone :</strong> {appointmentForDossier.telephone || 'Non renseigné'}</p>
                <p><strong>Date du rendez-vous :</strong> {new Date(appointmentForDossier.date).toLocaleDateString('fr-FR')} à {appointmentForDossier.heure}</p>
                <p><strong>Motif :</strong> {appointmentForDossier.motif || 'Non renseigné'}</p>
              </div>
            </div>

            <form onSubmit={(e) => {
              e.preventDefault();
              handleCreateDossierFromAppointment(true);
            }} className="space-y-4">
              <div>
                <Label htmlFor="dossier-titre">Titre du dossier *</Label>
                <Input
                  id="dossier-titre"
                  type="text"
                  value={dossierFormData.titre}
                  onChange={(e) => setDossierFormData({ ...dossierFormData, titre: e.target.value })}
                  required
                  disabled={isCreatingDossier}
                />
              </div>

              <div>
                <Label htmlFor="dossier-description">Description</Label>
                <Textarea
                  id="dossier-description"
                  value={dossierFormData.description}
                  onChange={(e) => setDossierFormData({ ...dossierFormData, description: e.target.value })}
                  rows={4}
                  disabled={isCreatingDossier}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <Label htmlFor="dossier-categorie">Catégorie *</Label>
                  <select
                    id="dossier-categorie"
                    value={dossierFormData.categorie}
                    onChange={(e) => {
                      setDossierFormData({ 
                        ...dossierFormData, 
                        categorie: e.target.value,
                        type: '' // Réinitialiser le type quand on change de catégorie
                      });
                    }}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                    required
                    disabled={isCreatingDossier}
                  >
                    {Object.entries(categories).map(([key, cat]) => (
                      <option key={key} value={key}>{cat.label}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <Label htmlFor="dossier-type">Type *</Label>
                  <select
                    id="dossier-type"
                    value={dossierFormData.type}
                    onChange={(e) => setDossierFormData({ ...dossierFormData, type: e.target.value })}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                    required
                    disabled={isCreatingDossier || !dossierFormData.categorie}
                  >
                    <option value="">Sélectionnez un type</option>
                    {categories[dossierFormData.categorie as keyof typeof categories]?.types.map((type) => (
                      <option key={type.value} value={type.value}>{type.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <Label htmlFor="dossier-priorite">Priorité</Label>
                <select
                  id="dossier-priorite"
                  value={dossierFormData.priorite}
                  onChange={(e) => setDossierFormData({ ...dossierFormData, priorite: e.target.value })}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                  disabled={isCreatingDossier}
                >
                  <option value="basse">Basse</option>
                  <option value="normale">Normale</option>
                  <option value="haute">Haute</option>
                  <option value="urgente">Urgente</option>
                </select>
              </div>

              <div className="flex gap-3 justify-end pt-4 border-t">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => handleCreateDossierFromAppointment(false)}
                  disabled={isCreatingDossier}
                >
                  Marquer effectué sans dossier
                </Button>
                <Button
                  type="submit"
                  disabled={isCreatingDossier || !dossierFormData.titre || !dossierFormData.categorie || !dossierFormData.type}
                >
                  {isCreatingDossier ? 'Création...' : 'Créer le dossier'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}


