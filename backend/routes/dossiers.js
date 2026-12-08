const express = require('express');
const mongoose = require('mongoose');
const { body, validationResult } = require('express-validator');
const Dossier = require('../models/Dossier');
const User = require('../models/User');
const Notification = require('../models/Notification');
const { getDefaultEtapes } = require('../utils/defaultEtapes');
const StandaloneTarificationRequest = require('../models/StandaloneTarificationRequest');
const { protect, authorize } = require('../middleware/auth');
const pieceUpload = require('../utils/pieceUpload');
const { getAssignedDossierIds, userHasPermission, isUserOnDossierTeam, getScopedDossierModifyViolations } = require('../utils/accessScope');
const { sendTransactionalEmail, escapeHtml } = require('../utils/emailNotifications');
const { sendTemplatedTransactionalEmail } = require('../utils/emailTemplateMailer');
const { getPrimaryFrontendUrl } = require('../utils/frontendOrigins');
const { sendSMS, sendNotificationSMS, formatPhoneNumber } = require('../sendSMS');
const { sendNotificationWhatsAppOrSMS } = require('../services/whatsappService');
const { triggerAutomations } = require('../services/dossierAutomations');

const router = express.Router();
const MIN_REMINDER_INTERVAL_MS = 48 * 60 * 60 * 1000; // 48h

/** Montant fixe Ada Papers (number, chaîne, Decimal128, etc.) - même logique que le front. */
function normalizeMontantTarificationFixe(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, v);
  if (typeof v === 'object' && typeof v?.toString === 'function') {
    const s = String(v.toString()).replace(/\s/g, '').replace(',', '.');
    const n = Number(s);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const s = String(v).replace(/\s/g, '').replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const TARIFICATION_INSTALLMENT_MIN_AMOUNT = 100;

function getTarificationReferenceAmount(dossier) {
  const fixedAmount = normalizeMontantTarificationFixe(dossier?.montantTarificationFixe);
  if (fixedAmount > 0) return fixedAmount;

  const prestations = Array.isArray(dossier?.tarificationPrestations) ? dossier.tarificationPrestations : [];
  const prestationsDue = prestations
    .filter((p) => String(p?.statut || 'a_regler') === 'a_regler')
    .reduce((acc, p) => acc + normalizeMontantTarificationFixe(p?.montant), 0);
  if (prestationsDue > 0) return prestationsDue;

  if (dossier?.formuleTarifaire === 'premium') return 150;
  if (dossier?.formuleTarifaire === 'standard') return 250;

  return 0;
}

function normalizeTarificationEcheancesPayload(input, existing = [], userId) {
  if (!Array.isArray(input)) return [];
  const existingRows = Array.isArray(existing) ? existing : [];

  return input
    .map((row, idx) => {
      const rowId = row?._id ? String(row._id) : '';
      const existingRow = rowId ? existingRows.find((item) => String(item?._id || '') === rowId) : null;
      const montant = normalizeMontantTarificationFixe(
        typeof row?.montant === 'string' ? row.montant.replace(',', '.').trim() : row?.montant
      );
      const dateEcheance = row?.dateEcheance ? new Date(row.dateEcheance) : null;
      if (!dateEcheance || Number.isNaN(dateEcheance.getTime()) || montant <= 0) return null;

      const previousDueMs = existingRow?.dateEcheance ? new Date(existingRow.dateEcheance).getTime() : null;
      const nextDueMs = dateEcheance.getTime();
      const notifiedAvantEcheanceAt =
        previousDueMs != null && previousDueMs === nextDueMs ? existingRow?.notifiedAvantEcheanceAt : undefined;

      return {
        _id: existingRow?._id,
        label: String(row?.label || existingRow?.label || `Échéance ${idx + 1}`).trim().slice(0, 160),
        montant,
        dateEcheance,
        statut:
          existingRow?.statut === 'reglee' || row?.statut === 'reglee' ? 'reglee' : 'a_regler',
        regleeAt: existingRow?.regleeAt,
        regleeBy: existingRow?.regleeBy,
        notifiedAvantEcheanceAt,
        createdAt: existingRow?.createdAt || new Date(),
        createdBy: existingRow?.createdBy || userId,
      };
    })
    .filter(Boolean)
    .slice(0, 24);
}

function serializeTarificationInstallmentPlan(echeances) {
  const rows = Array.isArray(echeances) ? echeances : [];
  return JSON.stringify(
    rows
      .map((row) => ({
        label: String(row?.label || '').trim(),
        montant: normalizeMontantTarificationFixe(row?.montant),
        dateIso: row?.dateEcheance
          ? new Date(row.dateEcheance).toISOString().slice(0, 10)
          : '',
      }))
      .sort(
        (a, b) =>
          a.dateIso.localeCompare(b.dateIso, 'fr') || a.label.localeCompare(b.label, 'fr')
      )
  );
}

function buildTarificationInstallmentPlanMessage(dossierTitle, echeances, devise) {
  const deviseSuffix = devise === 'XOF' ? 'XOF' : 'EUR';
  const rows = Array.isArray(echeances) ? echeances : [];
  const lines = rows.map((row, index) => {
    const label = String(row?.label || `Échéance ${index + 1}`).trim() || `Échéance ${index + 1}`;
    const dueLabel = row?.dateEcheance
      ? new Date(row.dateEcheance).toLocaleDateString('fr-FR', {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
        })
      : 'date à confirmer';
    const amountText = normalizeMontantTarificationFixe(row?.montant).toLocaleString('fr-FR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const paid = String(row?.statut || 'a_regler') === 'reglee';
    return `- ${label} : ${amountText} ${deviseSuffix} le ${dueLabel}${paid ? ' (réglée)' : ''}`;
  });

  return `Pour le dossier « ${dossierTitle} », votre règlement en plusieurs fois a été défini dans la rubrique Tarification :\n${lines.join(
    '\n'
  )}\n\nUn rappel vous sera adressé 3 jours avant chaque échéance à régler.`;
}

// Helper function pour créer une notification
function sanitizeDossierForPartenaire(dossier) {
  const o = dossier && typeof dossier.toObject === 'function' ? dossier.toObject() : { ...dossier };
  delete o.formuleTarifaire;
  delete o.formuleTarifaireChoisieAt;
  delete o.formuleTarifaireReminderSent;
  delete o.montantTarificationFixe;
  delete o.montantTarificationFixeAt;
  delete o.montantTarificationFixeBy;
  delete o.tarificationPrestations;
  delete o.tarificationNotificationSentAt;
  delete o.tarificationLastNotifySummary;
  delete o.paiementTarificationEffectue;
  delete o.paiementTarificationEffectueAt;
  delete o.paiementTarificationEffectueBy;
  delete o.fraisExoneres;
  delete o.fraisExoneresAt;
  delete o.fraisExoneresBy;
  delete o.fraisExoneresMotif;
  return o;
}

const createNotification = async (userId, type, titre, message, lien = null, metadata = {}) => {
  try {
    if (!userId) {
      console.warn('⚠️ Pas de notification créée : userId manquant');
      return null; // Pas de notification si pas d'utilisateur
    }
    
    console.log('📧 Création de notification:', { userId, type, titre, message: message ? message.substring(0, 50) + '...' : 'message vide' });
    
    const notification = await Notification.create({
      user: userId,
      type,
      titre,
      message,
      lien,
      metadata
    });
    
    console.log('✅ Notification créée avec succès:', notification._id);
    return notification;
  } catch (error) {
    console.error('❌ Erreur lors de la création de la notification:', error);
    console.error('❌ Détails:', { userId, type, titre, error: error.message, stack: error.stack });
    // Ne pas bloquer l'action principale si la notification échoue
    // Retourner null pour indiquer l'échec sans bloquer
    return null;
  }
};

// Rôles du cabinet notifiés lors d'une nouvelle demande publique.
const ADMIN_NOTIFY_ROLES = ['admin', 'superadmin'];

// Récupère les adresses e-mail du cabinet depuis ADMIN_EMAILS (séparateurs , ; espace).
function parseAdminEmails() {
  const raw = process.env.ADMIN_EMAILS || '';
  return raw
    .split(/[,;\s]+/)
    .map((e) => e.trim())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
}

/**
 * Notifie le cabinet et le demandeur lors du dépôt d'une demande publique
 * (visiteur non connecté) : notif in-app aux admins, e-mail au cabinet, et
 * e-mail au demandeur (invitation à créer un compte, ou accusé de réception).
 */
const handlePublicDemandeNotifications = async ({ dossier, existingUser, clientNom, clientPrenom, clientEmail, clientTelephone }) => {
  const frontUrl = (getPrimaryFrontendUrl() || '').replace(/\/+$/, '');
  const email = (clientEmail || '').trim();
  const prenom = clientPrenom || existingUser?.firstName || '';
  const nom = clientNom || existingUser?.lastName || '';
  const fullName = `${prenom} ${nom}`.trim() || email || 'Demandeur';
  const titre = dossier.titre || 'Nouvelle demande';
  const adminUrl = `${frontUrl}/admin/dossiers`;
  const suiviUrl = dossier.suiviToken ? `${frontUrl}/suivi/${dossier.suiviToken}` : '';

  // 1) Notifications in-app à tous les admins/superadmins actifs.
  try {
    const admins = await User.find({ role: { $in: ADMIN_NOTIFY_ROLES }, isActive: true }).select('_id');
    for (const admin of admins) {
      await createNotification(
        admin._id,
        'dossier_created',
        'Nouvelle demande à valider',
        `Nouvelle demande "${titre}" déposée par ${fullName}. En attente de validation.`,
        '/admin/dossiers',
        { dossierId: dossier._id.toString(), estDemandePublique: true }
      );
    }
  } catch (e) {
    console.error('⚠️ Notif in-app admins (demande publique):', e.message || e);
  }

  // 2) E-mail groupé au cabinet (ADMIN_EMAILS).
  const adminEmails = parseAdminEmails();
  // Envoi individuel : le mailer n'accepte qu'un destinataire par appel.
  for (const adminEmail of adminEmails) {
    try {
      await sendTemplatedTransactionalEmail({
        templateCode: 'demande_publique_admin',
        eventKey: 'demande_publique_admin',
        to: adminEmail,
        toName: 'Équipe Ada Papers',
        variables: { fullName, email, telephone: clientTelephone || '', titre, categorie: dossier.categorie || '', adminUrl },
        fallback: {
          subject: `Nouvelle demande à valider - ${titre}`,
          htmlContent: `<p>Une nouvelle demande a été déposée depuis le site :</p>
<ul>
<li><strong>Demandeur :</strong> ${escapeHtml(fullName)}</li>
<li><strong>Email :</strong> ${escapeHtml(email)}</li>
<li><strong>Téléphone :</strong> ${escapeHtml(clientTelephone || '-')}</li>
<li><strong>Type :</strong> ${escapeHtml(dossier.categorie || '-')}</li>
<li><strong>Objet :</strong> ${escapeHtml(titre)}</li>
</ul>
<p>Elle est en attente de validation dans le back-office : <a href="${escapeHtml(adminUrl)}">${escapeHtml(adminUrl)}</a></p>`,
          textContent: `Nouvelle demande déposée depuis le site.
Demandeur : ${fullName}
Email : ${email}
Téléphone : ${clientTelephone || '-'}
Type : ${dossier.categorie || '-'}
Objet : ${titre}
À valider : ${adminUrl}`,
        },
      });
    } catch (e) {
      console.error('⚠️ Email cabinet (demande publique):', e.message || e);
    }
  }

  // 3) Côté demandeur.
  if (existingUser) {
    // Compte déjà existant : notif in-app + accusé de réception par e-mail.
    try {
      await createNotification(
        existingUser._id,
        'dossier_created',
        'Demande reçue',
        `Votre demande "${titre}" a bien été reçue. Elle est en attente de validation par notre équipe.`,
        '/client/dossiers',
        { dossierId: dossier._id.toString() }
      );
    } catch (e) { console.error('⚠️ Notif client (demande publique):', e.message || e); }

    if (email) {
      try {
        await sendTemplatedTransactionalEmail({
          templateCode: 'demande_publique_recue',
          eventKey: 'demande_publique_recue',
          to: email,
          toName: fullName,
          variables: { prenom, titre, espaceUrl: `${frontUrl}/client/dossiers` },
          fallback: {
            subject: 'Votre demande a bien été prise en compte - Ada Papers',
            htmlContent: `<p>Bonjour ${escapeHtml(prenom || '')},</p><p>Votre demande « ${escapeHtml(titre)} » a bien été <strong>prise en compte</strong>. Notre équipe vous contactera dans les plus brefs délais.</p><p>Vous pouvez la suivre depuis votre espace : <a href="${escapeHtml(frontUrl)}/client/dossiers">${escapeHtml(frontUrl)}/client/dossiers</a></p>`,
            textContent: `Bonjour ${prenom || ''},

Votre demande "${titre}" a bien été prise en compte. Notre équipe vous contactera dans les plus brefs délais.
Suivi : ${frontUrl}/client/dossiers`,
          },
        });
      } catch (e) { console.error('⚠️ Email client existant (demande publique):', e.message || e); }
    }
  } else if (email) {
    // Visiteur sans compte : invitation à créer un compte avec le même e-mail.
    const signupUrl = `${frontUrl}/auth/signup?email=${encodeURIComponent(email)}`;
    try {
      await sendTemplatedTransactionalEmail({
        templateCode: 'demande_publique_invitation',
        eventKey: 'demande_publique_invitation',
        to: email,
        toName: fullName,
        variables: { prenom, titre, signupUrl, email },
        fallback: {
          subject: 'Votre demande a bien été prise en compte - Ada Papers',
          htmlContent: `<p>Bonjour ${escapeHtml(prenom || '')},</p><p>Votre demande « ${escapeHtml(titre)} » a bien été <strong>prise en compte</strong>. Notre équipe vous contactera dans les plus brefs délais.</p>${suiviUrl ? `<p><strong>Suivez l'avancement de votre dossier</strong> et déposez les documents demandés directement depuis votre lien de suivi :</p><p><a href="${escapeHtml(suiviUrl)}" style="display:inline-block;padding:10px 18px;background:#f97316;color:#fff;border-radius:6px;text-decoration:none;">Suivre mon dossier</a></p>` : ''}<p>Vous pouvez aussi créer un compte avec cette même adresse e-mail pour un suivi permanent : <a href="${escapeHtml(signupUrl)}">créer mon compte</a>.</p>`,
          textContent: `Bonjour ${prenom || ''},

Votre demande "${titre}" a bien été prise en compte. Notre équipe vous contactera dans les plus brefs délais.
${suiviUrl ? `Suivez votre dossier et déposez les documents demandés : ${suiviUrl}\n` : ''}Créer un compte pour un suivi permanent : ${signupUrl}`,
        },
      });
      dossier.invitationSentAt = new Date();
      await dossier.save();
    } catch (e) { console.error('⚠️ Email invitation (demande publique):', e.message || e); }
  }
};

function getTarificationLinkByRole(role) {
  if (role === 'partenaire') return '/partenaire';
  if (role === 'admin' || role === 'superadmin') return '/admin/dossiers/tarification';
  return '/client/tarification';
}

const STANDARD_STATUT_LABELS = {
  recu: 'Reçu',
  accepte: 'Accepté',
  refuse: 'Refusé',
  en_cours: 'En cours',
  cloture: 'Clôturé',
  annule: 'Archivé',
  en_attente: 'En attente',
  en_attente_onboarding: 'En attente d\'onboarding (RDV)',
  en_cours_instruction: 'En cours d\'instruction (constitution dossier)',
  pieces_manquantes: 'Pièces manquantes (relance client)',
  dossier_complet: 'Dossier Complet',
  depose: 'Déposé',
  reception_confirmee: 'Réception confirmée',
  complement_demande: 'Complément demandé (avec date limite)',
  decision_defavorable: 'Décision défavorable',
  communication_motifs: 'Communication des Motifs',
  recours_preparation: 'Recours en préparation',
  refere_mesures_utiles: 'Référé Mesures Utiles',
  refere_suspension_rep: 'Référé suspension et REP',
  gain_cause: 'Gain de cause',
  rejet: 'Rejet',
  decision_favorable: 'Décision favorable',
  autre: 'Autre',
};

/**
 * Libellé d'un statut en tenant compte des étapes personnalisées du dossier :
 * un id technique `custom_<timestamp>` est remplacé par le libellé exact choisi
 * à l'édition des étapes (etapesSupplementaires). Jamais d'id brut dans les
 * notifications / e-mails / historiques.
 */
function statutLabelForDossier(dossier, statut) {
  const s = String(statut || '').trim();
  if (!s) return s;
  const etapes = Array.isArray(dossier?.etapesSupplementaires) ? dossier.etapesSupplementaires : [];
  const matched = etapes.find(
    (e) => e && (String(e.id || '') === s || String(e.label || '') === s)
  );
  if (matched && matched.label) return String(matched.label);
  if (STANDARD_STATUT_LABELS[s]) return STANDARD_STATUT_LABELS[s];
  if (/^custom[_-]\d+$/i.test(s)) return 'Étape personnalisée';
  return s;
}

// Helper function pour notifier toutes les parties lors d'une modification de dossier
const notifyDossierModification = async (dossier, modifier, changes = {}) => {
  try {
    if (changes.skipAllPingAndSms === true) {
      console.log('⏭️ notifyDossierModification ignorée (montant tarification - aucun ping / email).');
      return;
    }
    const modifierName = `${modifier.firstName} ${modifier.lastName}`;
    const modifierRole = modifier.role;
    const dossierTitle = dossier.titre || dossier.numero || 'Votre dossier';
    
    // Liste des utilisateurs à notifier
    const usersToNotify = [];
    
    // 1. Le client (propriétaire du dossier)
    if (dossier.user) {
      const clientId = dossier.user._id ? dossier.user._id.toString() : dossier.user.toString();
      usersToNotify.push({
        userId: clientId,
        user: dossier.user,
        role: 'client'
      });
    }
    
    
    // 4. L'admin assigné (si différent du modificateur)
    if (dossier.assignedTo) {
      const assignedId = dossier.assignedTo._id ? dossier.assignedTo._id.toString() : dossier.assignedTo.toString();
      const modifierId = modifier._id ? modifier._id.toString() : modifier.id.toString();
      if (assignedId !== modifierId) {
        if (!usersToNotify.find(u => u.userId === assignedId)) {
          const assignedUser = await User.findById(assignedId);
          if (assignedUser) {
            usersToNotify.push({
              userId: assignedId,
              user: assignedUser,
              role: 'admin',
              isAssigned: true
            });
          }
        }
      }
    }
    
    // Créer les notifications pour tous les utilisateurs concernés
    let qualityLabel = 'Administrateur';
    
    const notificationMessage = changes.newStatut && changes.oldStatut !== changes.newStatut
      ? `Le dossier "${dossierTitle}" a été modifié par ${modifierName} (${qualityLabel}). Statut: ${statutLabelForDossier(dossier, changes.newStatut)}`
      : `Le dossier "${dossierTitle}" a été modifié par ${modifierName} (${qualityLabel})`;
    
    for (const userInfo of usersToNotify) {
      const skipClientPing =
        (changes.skipClientEtapesOnlyNotify === true && userInfo.role === 'client') ||
        (changes.skipClientTarificationOnlyNotify === true && userInfo.role === 'client') ||
        (changes.onlyAssignmentChanged === true && userInfo.role === 'client');
      const skipClientSmsBecauseStandby =
        userInfo.role === 'client' && !!dossier.isStandby;

      // Notification dashboard
      const lien = userInfo.role === 'client' 
        ? `/client/dossiers/${dossier._id}`
        : `/admin/dossiers/${dossier._id}`;
      
      if (!skipClientPing) {
        await createNotification(
          userInfo.userId,
          'dossier_updated',
          'Dossier modifié',
          notificationMessage,
          lien,
          {
            dossierId: dossier._id.toString(),
            dossierTitre: dossierTitle,
            modifiedBy: modifier._id ? modifier._id.toString() : modifier.id.toString(),
            modifierName: modifierName,
            modifierRole: modifierRole,
            changes: changes
          }
        );
      }
      
      // Email au client uniquement (priorité email - pas de SMS en doublon)
      if (
        userInfo.role === 'client' &&
        !skipClientPing &&
        !skipClientSmsBecauseStandby &&
        !changes.skipSms &&
        userInfo.user &&
        userInfo.user.email
      ) {
        try {
          await sendTransactionalEmail({
            to: userInfo.user.email,
            toName: `${userInfo.user.firstName || ''} ${userInfo.user.lastName || ''}`.trim(),
            subject: 'Votre dossier a été mis à jour - Ada Papers',
            htmlContent: `<p>Bonjour,</p><p>Nous vous informons qu’une mise à jour a été effectuée sur votre dossier.</p><p>${escapeHtml(notificationMessage)}</p><p>Nous vous invitons à consulter votre espace client pour prendre connaissance des informations détaillées.</p>`,
            textContent: `Bonjour,

Nous vous informons qu’une mise à jour a été effectuée sur votre dossier.
${notificationMessage}

Nous vous invitons à consulter votre espace client pour prendre connaissance des informations détaillées.`,
          });
        } catch (emailErr) {
          console.error(`⚠️ Erreur lors de l'envoi de l'email dossier à ${userInfo.user.email}:`, emailErr);
        }
      }
    }
    
    console.log(`✅ Notifications envoyées à ${usersToNotify.length} utilisateur(s) pour la modification du dossier ${dossier._id}`);

    // NOTE métier : les changements d'assignation ne doivent pas être notifiés au client.
  } catch (error) {
    console.error('❌ Erreur lors de la notification de modification:', error);
    // Ne pas bloquer la modification si la notification échoue
  }
};

// @route   POST /api/user/dossiers
// @desc    Créer un nouveau dossier (Public pour visiteurs, Private pour utilisateurs connectés)
// @access  Public/Private
router.post(
  '/',
  [
    body('titre').optional().trim(),
    body('categorie').optional().isIn(['sejour_titres', 'contentieux_administratif', 'asile', 'regroupement_familial', 'nationalite_francaise', 'eloignement_urgence', 'constitution_societe', 'autre']),
    body('statut').optional().isString().trim().isLength({ max: 200 }),
    body('priorite').optional().isIn(['basse', 'normale', 'haute', 'urgente'])
  ],
  // Middleware d'authentification optionnel
  async (req, res, next) => {
    // Si un token est fourni, vérifier l'authentification
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      return protect(req, res, next);
    }
    // Sinon, continuer sans authentification (visiteur)
    next();
  },
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          message: 'Erreurs de validation',
          errors: errors.array()
        });
      }

      const {
        userId: bodyUserId,
        clientNom,
        clientPrenom,
        clientEmail,
        clientTelephone,
        titre,
        description,
        categorie,
        type,
        statut,
        priorite,
        dateEcheance,
        notes,
        assignedTo,
        rendezVousId,
        whatsappConvId
      } = req.body;

      const normalizedTitre = [titre, req.body?.title, req.body?.nomDossier, req.body?.nom]
        .find((v) => typeof v === 'string' && v.trim().length > 0)?.trim() || '';

      // Création depuis l'espace admin: le nom du dossier est obligatoire.
      if (req.user && (req.user.role === 'admin' || req.user.role === 'superadmin') && !normalizedTitre) {
        return res.status(400).json({
          success: false,
          message: 'Le nom du dossier est requis'
        });
      }

      // Vérifier si un utilisateur est spécifié (pour utilisateurs connectés)
      let user = null;
      let finalUserId = bodyUserId;

      // Auto-assigner uniquement si c'est un client qui crée son propre dossier
      // Les admins/superadmins ne sont pas auto-assignés (ils créent pour des clients tiers)
      if (!finalUserId && req.user && req.user.id && req.user.role === 'client') {
        finalUserId = req.user.id;
      }

      // Quand un admin crée un dossier avec un email client, rattacher au compte existant
      if (!finalUserId && req.user && (req.user.role === 'admin' || req.user.role === 'superadmin') && clientEmail) {
        const emailOk = typeof clientEmail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail.trim());
        if (emailOk) {
          try {
            const existing = await User.findOne({ email: clientEmail.trim().toLowerCase() });
            if (existing && existing.role === 'client') {
              user = existing;
              finalUserId = existing._id;
            }
          } catch (e) {
            console.warn('Recherche compte client par email impossible:', e.message || e);
          }
        }
      }

      if (finalUserId && !user) {
        user = await User.findById(finalUserId);
        if (!user) {
          return res.status(404).json({
            success: false,
            message: 'Utilisateur non trouvé'
          });
        }
      }

      // Réponses structurées du formulaire (rubriques) - séparées de la description libre.
      const champsFormulaireClean = Array.isArray(req.body.champsFormulaire)
        ? req.body.champsFormulaire
            .filter((c) => c && c.valeur !== undefined && c.valeur !== null && String(c.valeur).trim() !== '')
            .slice(0, 100)
            .map((c) => ({
              nom: String(c.nom || '').slice(0, 120),
              libelle: String(c.libelle || c.nom || '').slice(0, 200),
              valeur: String(c.valeur).slice(0, 2000),
            }))
        : [];

      // Demande publique = soumission par un visiteur non authentifié.
      const isPublicDemande = !req.user;
      let publicDemandeExistingUser = null;
      if (isPublicDemande) {
        // Nom, prénom et téléphone obligatoires ; l'e-mail est facultatif.
        const nomOk = typeof clientNom === 'string' && clientNom.trim().length > 0;
        const prenomOk = typeof clientPrenom === 'string' && clientPrenom.trim().length > 0;
        const telOk = typeof clientTelephone === 'string' && clientTelephone.trim().length > 0;
        if (!nomOk || !prenomOk || !telOk) {
          return res.status(400).json({
            success: false,
            message: 'Le nom, le prénom et le téléphone sont requis pour déposer une demande.'
          });
        }
        // Si un e-mail valide est fourni et correspond à un compte, rattacher la demande à ce compte.
        const emailOk = typeof clientEmail === 'string'
          && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail.trim());
        if (emailOk) {
          try {
            const existing = await User.findOne({ email: clientEmail.trim().toLowerCase() });
            if (existing) {
              publicDemandeExistingUser = existing;
              user = existing;
              finalUserId = existing._id;
            }
          } catch (e) {
            console.warn('Recherche compte existant (demande publique) impossible:', e.message || e);
          }
        }
      }

      // Vérifier si un membre de l'équipe est assigné (seulement pour les admins)
      let assignedUser = null;
      if (assignedTo) {
        // Seuls les admins peuvent assigner des dossiers
        if (!req.user || (req.user.role !== 'admin' && req.user.role !== 'superadmin')) {
          return res.status(403).json({
            success: false,
            message: 'Seuls les administrateurs peuvent assigner des dossiers'
          });
        }
        assignedUser = await User.findById(assignedTo);
        if (!assignedUser) {
          return res.status(404).json({
            success: false,
            message: 'Membre de l\'équipe assigné non trouvé'
          });
        }
        // Vérifier que l'utilisateur assigné est un admin ou superadmin
        if (assignedUser.role !== 'admin' && assignedUser.role !== 'superadmin') {
          return res.status(400).json({
            success: false,
            message: 'Le dossier ne peut être assigné qu\'à un membre de l\'équipe (admin ou superadmin)'
          });
        }
      }

      const categorieFinale = categorie || 'autre';
      const creatorId = req.user ? req.user.id : null;
      const dossier = await Dossier.create({
        user: finalUserId || null,
        clientNom: finalUserId ? null : clientNom,
        clientPrenom: finalUserId ? null : clientPrenom,
        clientEmail: finalUserId ? user.email : clientEmail,
        clientTelephone: finalUserId ? user.phone : clientTelephone,
        titre: normalizedTitre,
        description: description || '',
        categorie: categorieFinale,
        type: type || '',
        statut: isPublicDemande ? 'en_attente_validation' : (statut || 'recu'),
        priorite: priorite || 'normale',
        dateEcheance: dateEcheance || null,
        notes: notes || '',
        champsFormulaire: champsFormulaireClean,
        suiviToken: require('crypto').randomBytes(24).toString('hex'),
        estDemandePublique: isPublicDemande,
        createdBy: creatorId,
        assignedTo: assignedTo || null,
        rendezVous: rendezVousId ? [rendezVousId] : [],
        etapesSupplementaires: getDefaultEtapes(categorieFinale, creatorId),
      });

      if (assignedTo) {
        dossier.teamMembers = Array.from(new Set([...(dossier.teamMembers || []).map((id) => id.toString()), assignedTo.toString()]));
        await dossier.save();
      }

      // Lier le dossier à la conversation WhatsApp si l'ID est fourni
      if (whatsappConvId) {
        try {
          const WhatsappConversation = require('../models/WhatsappConversation');
          await WhatsappConversation.findByIdAndUpdate(
            whatsappConvId,
            { $addToSet: { dossierIds: dossier._id } }
          );
        } catch (e) {
          console.warn('Lien dossier-conversation WhatsApp impossible:', e.message || e);
        }
      }

      // Demande publique : prévenir le cabinet (in-app + e-mail) et le demandeur.
      if (isPublicDemande) {
        try {
          await handlePublicDemandeNotifications({
            dossier,
            existingUser: publicDemandeExistingUser,
            clientNom,
            clientPrenom,
            clientEmail,
            clientTelephone,
          });
        } catch (e) {
          console.error('⚠️ Notifications demande publique:', e.message || e);
          // Ne pas bloquer la création du dossier si les notifications échouent.
        }
      } else if (finalUserId && user && user.email) {
        // Titulaire de compte : e-mail de création (suivi via l'espace personnel ET le lien de suivi).
        try {
          const frontUrl = (getPrimaryFrontendUrl() || '').replace(/\/+$/, '');
          const suiviUrl = dossier.suiviToken ? `${frontUrl}/suivi/${dossier.suiviToken}` : '';
          await sendTemplatedTransactionalEmail({
            templateCode: 'dossier_cree_compte',
            eventKey: 'dossier_cree_compte',
            to: user.email,
            toName: `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.email,
            variables: { prenom: user.firstName || '', titre: dossier.titre || 'votre dossier', suiviUrl, espaceUrl: `${frontUrl}/client/dossiers` },
            fallback: {
              subject: 'Votre dossier a bien été créé - Ada Papers',
              htmlContent: `<p>Bonjour ${escapeHtml(user.firstName || '')},</p><p>Votre dossier « ${escapeHtml(dossier.titre || '')} » a bien été créé.</p><p>Vous pouvez suivre son évolution :</p><ul><li>depuis votre <a href="${escapeHtml(frontUrl)}/client/dossiers">espace personnel</a> ;</li>${suiviUrl ? `<li>ou via votre <a href="${escapeHtml(suiviUrl)}">lien de suivi</a>.</li>` : ''}</ul>`,
              textContent: `Bonjour ${user.firstName || ''},

Votre dossier "${dossier.titre || ''}" a bien été créé.
Suivi depuis votre espace : ${frontUrl}/client/dossiers${suiviUrl ? `
Lien de suivi : ${suiviUrl}` : ''}`,
            },
          });
        } catch (e) { console.error('⚠️ Email création (compte):', e.message || e); }
      }

      // Si le dossier est créé depuis un rendez-vous, lier le rendez-vous au dossier
      if (rendezVousId) {
        try {
          const RendezVous = require('../models/RendezVous');
          const rendezVous = await RendezVous.findById(rendezVousId);
          
          if (rendezVous) {
            rendezVous.dossierId = dossier._id;
            await rendezVous.save();
            console.log(`✅ Rendez-vous ${rendezVousId} lié au dossier ${dossier._id}`);
          }
        } catch (linkError) {
          console.error('Erreur lors de la liaison du rendez-vous au dossier:', linkError);
          // Ne pas bloquer la création du dossier si la liaison échoue
        }
      }

      // Si le dossier est créé depuis un rendez-vous, notifier les admins et le client
      if (rendezVousId) {
        try {
          const RendezVous = require('../models/RendezVous');
          const rendezVous = await RendezVous.findById(rendezVousId);
          
          if (rendezVous) {
            // Notifier le client (utilisateur connecté ou coordonnées du rendez-vous)
            if (finalUserId && user) {
              // Client connecté - notification + email
              try {
                await createNotification(
                  finalUserId,
                  'dossier_created',
                  'Nouveau dossier créé',
                  `Un nouveau dossier "${dossier.titre}" a été créé suite à votre rendez-vous du ${new Date(rendezVous.date).toLocaleDateString('fr-FR')} à ${rendezVous.heure}.`,
                  '/client/dossiers',
                  {
                    dossierId: dossier._id.toString(),
                    rendezVousId: rendezVousId.toString()
                  }
                );
                console.log(`✅ Notification créée pour le client: ${user.email}`);

                if (user.email) {
                  try {
                    await sendTransactionalEmail({
                      to: user.email,
                      toName: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
                      subject: 'Nouveau dossier créé - Ada Papers',
                      htmlContent: `<p>Bonjour ${escapeHtml(user.firstName || '')},</p><p>Nous vous confirmons la création de votre dossier « ${escapeHtml(dossier.titre)} » à la suite de votre rendez-vous.</p><p><strong>Date du rendez-vous :</strong> ${escapeHtml(new Date(rendezVous.date).toLocaleDateString('fr-FR'))} à ${escapeHtml(rendezVous.heure)}.</p><p>Votre dossier est désormais pris en charge par notre équipe. Vous serez informé(e) des prochaines étapes depuis votre espace client.</p>`,
                      textContent: `Bonjour ${user.firstName || ''},

Nous vous confirmons la création de votre dossier "${dossier.titre}" à la suite de votre rendez-vous.
Date du rendez-vous : ${new Date(rendezVous.date).toLocaleDateString('fr-FR')} à ${rendezVous.heure}

Votre dossier est désormais pris en charge par notre équipe. Vous serez informé(e) des prochaines étapes depuis votre espace client.`,
                    });
                  } catch (mailErr) {
                    console.error('⚠️ Erreur email dossier créé (client):', mailErr);
                  }
                }
              } catch (clientNotifError) {
                console.error('Erreur lors de la création de la notification client:', clientNotifError);
              }
            } else if (clientEmail) {
              // Client non connecté - chercher par email ou créer une notification pour l'email
              try {
                const userByEmail = await User.findOne({ email: clientEmail.toLowerCase() });
                if (userByEmail) {
                  await createNotification(
                    userByEmail._id,
                    'dossier_created',
                    'Nouveau dossier créé',
                    `Un nouveau dossier "${dossier.titre}" a été créé suite à votre rendez-vous du ${new Date(rendezVous.date).toLocaleDateString('fr-FR')} à ${rendezVous.heure}.`,
                    '/client/dossiers',
                    {
                      dossierId: dossier._id.toString(),
                      rendezVousId: rendezVousId.toString()
                    }
                  );
                  console.log(`✅ Notification créée pour le client: ${clientEmail}`);

                  if (userByEmail.email) {
                    try {
                      await sendTransactionalEmail({
                        to: userByEmail.email,
                        toName: `${userByEmail.firstName || ''} ${userByEmail.lastName || ''}`.trim(),
                        subject: 'Nouveau dossier créé - Ada Papers',
                        htmlContent: `<p>Bonjour,</p><p>Nous vous confirmons la création du dossier « ${escapeHtml(dossier.titre)} » à la suite de votre rendez-vous.</p><p><strong>Date du rendez-vous :</strong> ${escapeHtml(new Date(rendezVous.date).toLocaleDateString('fr-FR'))} à ${escapeHtml(rendezVous.heure)}.</p><p>Notre équipe assurera le suivi de votre dossier et vous contactera en cas de besoin complémentaire.</p>`,
                        textContent: `Bonjour,

Nous vous confirmons la création du dossier "${dossier.titre}" à la suite de votre rendez-vous.
Date du rendez-vous : ${new Date(rendezVous.date).toLocaleDateString('fr-FR')} à ${rendezVous.heure}

Notre équipe assurera le suivi de votre dossier et vous contactera en cas de besoin complémentaire.`,
                      });
                    } catch (mailErr) {
                      console.error('⚠️ Erreur email dossier créé:', mailErr);
                    }
                  }
                } else if (clientEmail && String(clientEmail).trim()) {
                  try {
                    await sendTransactionalEmail({
                      to: String(clientEmail).trim(),
                      toName: `${clientPrenom || ''} ${clientNom || ''}`.trim(),
                      subject: 'Nouveau dossier créé - Ada Papers',
                      htmlContent: `<p>Bonjour,</p><p>Nous vous confirmons la création du dossier « ${escapeHtml(dossier.titre)} » à la suite de votre rendez-vous.</p><p><strong>Date du rendez-vous :</strong> ${escapeHtml(new Date(rendezVous.date).toLocaleDateString('fr-FR'))} à ${escapeHtml(rendezVous.heure)}.</p><p>Nos équipes reviendront vers vous en cas de pièce ou information complémentaire.</p>`,
                      textContent: `Bonjour,

Nous vous confirmons la création du dossier "${dossier.titre}" à la suite de votre rendez-vous.
Date du rendez-vous : ${new Date(rendezVous.date).toLocaleDateString('fr-FR')} à ${rendezVous.heure}

Nos équipes reviendront vers vous en cas de pièce ou information complémentaire.`,
                    });
                  } catch (mailErr) {
                    console.error('⚠️ Erreur email dossier (invité):', mailErr);
                  }
                }
              } catch (clientNotifError) {
                console.error('Erreur lors de la notification du client:', clientNotifError);
              }
            }

            // Notifier tous les admins actifs
            if (req.user && (req.user.role === 'admin' || req.user.role === 'superadmin')) {
              const admins = await User.find({ 
                role: { $in: ['admin', 'superadmin'] },
                isActive: true,
                _id: { $ne: req.user._id } // Exclure l'admin qui a créé le dossier
              });
              
              for (const admin of admins) {
                await createNotification(
                  admin._id,
                  'dossier_created',
                  'Nouveau dossier créé depuis un rendez-vous',
                  `Un nouveau dossier "${dossier.titre}" a été créé ${finalUserId && user ? `pour ${user.firstName} ${user.lastName}` : `pour ${clientNom} ${clientPrenom}`} suite au rendez-vous du ${new Date(rendezVous.date).toLocaleDateString('fr-FR')}.`,
                  '/admin/dossiers',
                  {
                    dossierId: dossier._id.toString(),
                    rendezVousId: rendezVousId.toString(),
                    userId: finalUserId ? finalUserId.toString() : null
                  }
                );
              }
            }
          }
        } catch (notifError) {
          console.error('Erreur lors de la création des notifications:', notifError);
          // Ne pas bloquer la création du dossier si la notification échoue
        }
      }

      // Logger l'action (si utilisateur connecté)
      if (req.user) {
        try {
          const Log = require('../models/Log');
          await Log.create({
            action: 'dossier_created',
            user: req.user.id,
            userEmail: req.user.email,
            targetUser: finalUserId || null,
            targetUserEmail: finalUserId ? user.email : clientEmail,
            description: `${req.user.email} a créé le dossier "${normalizedTitre || 'Sans titre'}" ${finalUserId ? `pour ${user.email}` : `pour ${clientNom} ${clientPrenom} (non inscrit)`}`,
            ipAddress: req.ip || req.connection.remoteAddress || req.headers['x-forwarded-for'],
            userAgent: req.get('user-agent'),
            metadata: {
              dossierId: dossier._id.toString(),
              titre: normalizedTitre,
              categorie: dossier.categorie,
              type: dossier.type,
              statut,
              rendezVousId: rendezVousId || null
            }
          });
        } catch (logError) {
          console.error('Erreur lors de l\'enregistrement du log:', logError);
        }
      }

      res.status(201).json({
        success: true,
        message: 'Dossier créé avec succès',
        dossier
      });
    } catch (error) {
      console.error('Erreur lors de la création du dossier:', error);
      res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: error.message
      });
    }
  }
);

// Toutes les autres routes nécessitent une authentification
router.use(protect);

// @route   PATCH /api/user/dossiers/:id/valider
// @desc    Prendre en compte (valider) une demande publique en attente de validation
// @access  Private (cabinet)
router.patch(
  '/:id/valider',
  authorize('admin', 'superadmin', 'assistant', 'secretaire', 'juriste'),
  async (req, res) => {
    try {
      const dossier = await Dossier.findById(req.params.id);
      if (!dossier) {
        return res.status(404).json({ success: false, message: 'Dossier introuvable' });
      }

      dossier.statut = 'en_cours';
      dossier.validatedAt = dossier.validatedAt || new Date();
      dossier.validatedBy = req.user.id;
      await dossier.save();

      // E-mail de confirmation au demandeur (une seule fois). Titulaire de compte : on
      // utilise l'e-mail du compte rattaché si aucun clientEmail n'est renseigné.
      const frontUrl = (getPrimaryFrontendUrl() || '').replace(/\/+$/, '');
      let email = (dossier.clientEmail || '').trim();
      let prenom = dossier.clientPrenom || '';
      if (!email && dossier.user) {
        try {
          const holder = await User.findById(dossier.user).select('email firstName').lean();
          if (holder?.email) { email = holder.email; prenom = prenom || holder.firstName || ''; }
        } catch (e) { /* ignore */ }
      }
      let confirmationEmailSent = false;
      if (email && !dossier.confirmationSentAt) {
        const signupUrl = `${frontUrl}/auth/signup?email=${encodeURIComponent(email)}`;
        const suiviUrl = dossier.suiviToken ? `${frontUrl}/suivi/${dossier.suiviToken}` : `${frontUrl}/client/dossiers`;
        try {
          await sendTemplatedTransactionalEmail({
            templateCode: 'demande_publique_confirmation',
            eventKey: 'demande_publique_confirmation',
            to: email,
            toName: `${dossier.clientPrenom || ''} ${dossier.clientNom || ''}`.trim() || email,
            variables: { prenom, titre: dossier.titre || 'votre demande', espaceUrl: `${frontUrl}/client/dossiers`, signupUrl, suiviUrl },
            fallback: {
              subject: 'Votre demande a été prise en compte - Ada Papers',
              htmlContent: `<p>Bonjour ${escapeHtml(prenom || '')},</p><p>Bonne nouvelle : votre demande « ${escapeHtml(dossier.titre || '')} » a été <strong>prise en compte</strong> par notre équipe. Nous vous <strong>contacterons rapidement</strong> afin de recueillir les informations complémentaires nécessaires au traitement de votre dossier.</p><p>Suivez son avancement et déposez les documents demandés :</p><ul><li>via votre <a href="${escapeHtml(suiviUrl)}">lien de suivi</a> ;</li><li>ou depuis votre <a href="${escapeHtml(frontUrl)}/client/dossiers">espace personnel</a> si vous avez un compte.</li></ul>`,
              textContent: `Bonjour ${prenom || ''},

Votre demande "${dossier.titre || ''}" a été prise en compte par notre équipe.
Nous vous contacterons rapidement afin de recueillir les informations complémentaires nécessaires au traitement de votre dossier.
Lien de suivi : ${suiviUrl}
Ou depuis votre espace personnel : ${frontUrl}/client/dossiers`,
            },
          });
          dossier.confirmationSentAt = new Date();
          await dossier.save();
          confirmationEmailSent = true;
        } catch (e) {
          console.error('⚠️ Email confirmation (validation demande):', e.message || e);
        }
      }

      // Notification in-app au client si un compte est rattaché.
      if (dossier.user) {
        await createNotification(
          dossier.user,
          'dossier_created',
          'Demande prise en compte',
          `Votre demande "${dossier.titre}" a été prise en compte et est en cours de traitement.`,
          '/client/dossiers',
          { dossierId: dossier._id.toString() }
        );
      }

      return res.json({ success: true, message: 'Demande prise en compte', dossier, confirmationEmailSent });
    } catch (error) {
      console.error('Erreur validation demande:', error);
      return res.status(500).json({ success: false, message: 'Erreur serveur', error: error.message });
    }
  }
);

// @route   POST /api/user/dossiers/:id/recommandations
// @desc    (Équipe) Ajouter une recommandation (forme juridique + démarche) à un dossier
// @access  Private (équipe cabinet)
router.post(
  '/:id/recommandations',
  authorize('admin', 'superadmin', 'assistant', 'secretaire', 'juriste'),
  async (req, res) => {
    try {
      const dossier = await Dossier.findById(req.params.id);
      if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });

      const formeJuridiqueRecommandee = String((req.body && req.body.formeJuridiqueRecommandee) || '').trim();
      const demarcheRecommandee = String((req.body && req.body.demarcheRecommandee) || '').trim();
      const motif = String((req.body && req.body.motif) || '').trim();
      if (!formeJuridiqueRecommandee && !demarcheRecommandee) {
        return res.status(400).json({ success: false, message: 'Indiquez au moins une forme juridique ou une démarche recommandée.' });
      }

      dossier.recommandations = dossier.recommandations || [];
      dossier.recommandations.push({
        formeJuridiqueRecommandee,
        demarcheRecommandee,
        motif,
        statut: 'en_attente',
        createdBy: req.user.id,
        createdAt: new Date(),
      });
      await dossier.save();
      const created = dossier.recommandations[dossier.recommandations.length - 1];

      // Notifier le demandeur : in-app (si compte) + e-mail (compte ou clientEmail).
      const frontUrl = (getPrimaryFrontendUrl() || '').replace(/\/+$/, '');
      const titre = dossier.titre || 'votre dossier';
      let email = (dossier.clientEmail || '').trim();
      let prenom = dossier.clientPrenom || '';
      if (dossier.user) {
        try {
          const holder = await User.findById(dossier.user).select('email firstName').lean();
          if (holder?.email && !email) email = holder.email;
          if (holder?.firstName && !prenom) prenom = holder.firstName;
        } catch (e) { /* ignore */ }
        await createNotification(
          dossier.user,
          'dossier_updated',
          'Recommandation de notre équipe',
          `Notre équipe a émis une recommandation sur votre dossier « ${titre} ». Vous pouvez l'accepter ou la refuser.`,
          '/client/dossiers',
          { dossierId: dossier._id.toString(), recommandationId: created._id.toString() }
        );
      }
      if (email) {
        const suiviUrl = dossier.suiviToken ? `${frontUrl}/suivi/${dossier.suiviToken}` : '';
        const espaceUrl = `${frontUrl}/client/dossiers/${dossier._id}`;
        try {
          await sendTemplatedTransactionalEmail({
            templateCode: 'dossier_recommandation',
            eventKey: 'dossier_recommandation',
            to: email,
            toName: `${dossier.clientPrenom || ''} ${dossier.clientNom || ''}`.trim() || email,
            variables: { prenom, titre, formeJuridique: formeJuridiqueRecommandee, demarche: demarcheRecommandee, motif, suiviUrl, espaceUrl },
            fallback: {
              subject: `Une recommandation pour votre dossier - ${titre}`,
              htmlContent: `<p>Bonjour ${escapeHtml(prenom || '')},</p><p>Après examen de votre demande « ${escapeHtml(titre)} », notre équipe vous propose une <strong>recommandation</strong> :</p><ul>${formeJuridiqueRecommandee ? `<li><strong>Forme juridique conseillée :</strong> ${escapeHtml(formeJuridiqueRecommandee)}</li>` : ''}${demarcheRecommandee ? `<li><strong>Démarche à suivre :</strong> ${escapeHtml(demarcheRecommandee)}</li>` : ''}${motif ? `<li><strong>Pourquoi :</strong> ${escapeHtml(motif)}</li>` : ''}</ul><p>Vous pouvez l'<strong>accepter</strong> ou la <strong>refuser</strong> :</p><p>${suiviUrl ? `via votre <a href="${escapeHtml(suiviUrl)}">lien de suivi</a>` : ''}${suiviUrl ? ' ou ' : ''}depuis votre <a href="${escapeHtml(espaceUrl)}">espace personnel</a> si vous avez un compte.</p>`,
              textContent: `Bonjour ${prenom || ''},\n\nAprès examen de votre demande « ${titre} », notre équipe vous propose une recommandation :\n${formeJuridiqueRecommandee ? `- Forme juridique conseillée : ${formeJuridiqueRecommandee}\n` : ''}${demarcheRecommandee ? `- Démarche à suivre : ${demarcheRecommandee}\n` : ''}${motif ? `- Pourquoi : ${motif}\n` : ''}\nAcceptez ou refusez :\n${suiviUrl ? `Lien de suivi : ${suiviUrl}\n` : ''}Espace personnel : ${espaceUrl}`,
            },
          });
        } catch (e) { console.error('⚠️ Email recommandation:', e.message || e); }
      }

      return res.status(201).json({ success: true, message: 'Recommandation envoyée au demandeur.', recommandation: created, dossier });
    } catch (error) {
      console.error('Erreur création recommandation:', error);
      return res.status(500).json({ success: false, message: 'Erreur serveur', error: error.message });
    }
  }
);

// @route   PATCH /api/user/dossiers/:id/recommandations/:recId/decision
// @desc    (Client propriétaire) Accepter ou refuser une recommandation
// @access  Private (propriétaire du dossier)
router.patch('/:id/recommandations/:recId/decision', async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id);
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });

    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    const ownerId = dossier.user ? dossier.user.toString() : null;
    const isOwner = ownerId && ownerId === req.user.id.toString();
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ success: false, message: 'Accès non autorisé à ce dossier' });
    }

    const decision = String((req.body && req.body.decision) || '').trim();
    if (!['acceptee', 'refusee'].includes(decision)) {
      return res.status(400).json({ success: false, message: 'Décision invalide.' });
    }
    const rec = dossier.recommandations && dossier.recommandations.id(req.params.recId);
    if (!rec) return res.status(404).json({ success: false, message: 'Recommandation introuvable.' });
    if (rec.statut !== 'en_attente') {
      return res.status(409).json({ success: false, message: 'Cette recommandation a déjà fait l\'objet d\'une décision.' });
    }

    rec.statut = decision;
    rec.decidedAt = new Date();
    if (decision === 'refusee') rec.motifRefus = String((req.body && req.body.motifRefus) || '').trim().slice(0, 1000);
    if (decision === 'acceptee') {
      const { applyAcceptedRecommendation } = require('../utils/recommandations');
      applyAcceptedRecommendation(dossier, rec);
    }
    dossier.markModified('recommandations');
    await dossier.save();

    // Notifier l'équipe (in-app + e-mail).
    const titre = dossier.titre || 'un dossier';
    const frontUrl = (getPrimaryFrontendUrl() || '').replace(/\/+$/, '');
    const dossierUrl = `${frontUrl}/admin/dossiers?dossierId=${dossier._id.toString()}`;
    const verbe = decision === 'acceptee' ? 'accepté' : 'refusé';
    try {
      const admins = await User.find({ role: { $in: ADMIN_NOTIFY_ROLES }, isActive: true }).select('_id');
      for (const adm of admins) {
        await createNotification(
          adm._id,
          'dossier_updated',
          `Recommandation ${verbe}e`,
          `Le demandeur a ${verbe} une recommandation sur le dossier « ${titre} ».`,
          '/admin/dossiers',
          { dossierId: dossier._id.toString(), recommandationId: rec._id.toString() }
        );
      }
    } catch (e) { console.error('⚠️ Notif décision recommandation:', e.message || e); }
    for (const adminEmail of parseAdminEmails()) {
      try {
        await sendTemplatedTransactionalEmail({
          templateCode: 'dossier_recommandation_decision',
          eventKey: 'dossier_recommandation_decision',
          to: adminEmail,
          toName: 'Équipe Ada Papers',
          variables: { titre, decision: verbe, dossierUrl },
          fallback: {
            subject: `Recommandation ${verbe}e - ${titre}`,
            htmlContent: `<p>Le demandeur a <strong>${escapeHtml(verbe)}</strong> une recommandation sur le dossier « ${escapeHtml(titre)} ».</p><p>Ouvrir le dossier : <a href="${escapeHtml(dossierUrl)}">${escapeHtml(dossierUrl)}</a></p>`,
            textContent: `Le demandeur a ${verbe} une recommandation sur le dossier « ${titre} ».\nDossier : ${dossierUrl}`,
          },
        });
      } catch (e) { console.error('⚠️ Email décision recommandation:', e.message || e); }
    }

    return res.json({ success: true, message: decision === 'acceptee' ? 'Recommandation acceptée.' : 'Recommandation refusée.', recommandation: rec, dossier });
  } catch (error) {
    console.error('Erreur décision recommandation:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur', error: error.message });
  }
});

// ===================== FICHES DE CONSTITUTION (création d'entreprise) =====================

// @route   POST /api/user/dossiers/:id/fiche-requests
// @desc    (Équipe) Demander au demandeur de remplir une fiche (ex. SARL)
router.post('/:id/fiche-requests', authorize('admin', 'superadmin', 'assistant', 'secretaire', 'juriste'), async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id);
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    const { getSchema } = require('../fiches/registry');
    // Accepte un type unique (typeFiche) ou plusieurs (typeFiches[]) - dédupliqués.
    const rawTypes = Array.isArray(req.body && req.body.typeFiches) && req.body.typeFiches.length
      ? req.body.typeFiches
      : [(req.body && req.body.typeFiche) || ''];
    const types = [...new Set(rawTypes.map((t) => String(t || '').toLowerCase().trim()).filter(Boolean))];
    const valides = types.map((t) => ({ t, schema: getSchema(t) })).filter((x) => x.schema);
    if (valides.length === 0) return res.status(400).json({ success: false, message: 'Type de fiche inconnu.' });

    const FicheRequest = require('../models/FicheRequest');
    const message = String((req.body && req.body.message) || '').trim();
    const created = [];
    for (const { t, schema } of valides) {
      const fr = await FicheRequest.create({ dossier: dossier._id, typeFiche: t, titre: schema.titre, message, requestedBy: req.user.id });
      created.push(fr);
    }
    const titres = valides.map((x) => x.schema.titre);
    const titresTexte = titres.join(', ');
    const libelleNotif = titres.length > 1 ? `${titres.length} fiches` : `« ${titres[0]} »`;

    // Notifier le demandeur : une seule notif in-app + un seul e-mail listant toutes les fiches.
    const frontUrl = (getPrimaryFrontendUrl() || '').replace(/\/+$/, '');
    const titreDossier = dossier.titre || 'votre dossier';
    let email = (dossier.clientEmail || '').trim();
    let prenom = dossier.clientPrenom || '';
    if (dossier.user) {
      try {
        const holder = await User.findById(dossier.user).select('email firstName').lean();
        if (holder?.email && !email) email = holder.email;
        if (holder?.firstName && !prenom) prenom = holder.firstName;
      } catch (e) { /* ignore */ }
      await createNotification(dossier.user, 'document_request', 'Fiches à remplir',
        `Notre équipe vous demande de remplir ${libelleNotif} pour votre dossier « ${titreDossier} ».`,
        '/client/dossiers', { dossierId: dossier._id.toString() });
    }
    if (email) {
      const suiviUrl = dossier.suiviToken ? `${frontUrl}/suivi/${dossier.suiviToken}` : '';
      const espaceUrl = `${frontUrl}/client/dossiers/${dossier._id}`;
      const listeHtml = `<ul>${titres.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>`;
      try {
        await sendTemplatedTransactionalEmail({
          templateCode: 'dossier_fiche_request', eventKey: 'dossier_fiche_request', to: email,
          toName: `${dossier.clientPrenom || ''} ${dossier.clientNom || ''}`.trim() || email,
          variables: { prenom, titre: titreDossier, fiche: titresTexte, suiviUrl, espaceUrl },
          fallback: {
            subject: `${titres.length > 1 ? 'Des fiches' : 'Une fiche'} à remplir pour votre dossier - ${titreDossier}`,
            htmlContent: `<p>Bonjour ${escapeHtml(prenom || '')},</p><p>Pour avancer sur votre dossier « ${escapeHtml(titreDossier)} », merci de remplir en ligne ${titres.length > 1 ? 'les fiches suivantes' : 'la fiche suivante'} :</p>${listeHtml}<p>${suiviUrl ? `via votre <a href="${escapeHtml(suiviUrl)}">lien de suivi</a>` : ''}${suiviUrl ? ' ou ' : ''}depuis votre <a href="${escapeHtml(espaceUrl)}">espace personnel</a> si vous avez un compte.</p>`,
            textContent: `Bonjour ${prenom || ''},\n\nMerci de remplir en ligne ${titres.length > 1 ? 'les fiches suivantes' : 'la fiche suivante'} pour votre dossier « ${titreDossier} » :\n- ${titres.join('\n- ')}\n${suiviUrl ? `Lien de suivi : ${suiviUrl}\n` : ''}Espace personnel : ${espaceUrl}`,
          },
        });
      } catch (e) { console.error('⚠️ Email demande de fiche:', e.message || e); }
    }
    return res.status(201).json({ success: true, message: 'Fiches demandées au demandeur.', ficheRequests: created });
  } catch (error) {
    console.error('Erreur demande de fiche:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur', error: error.message });
  }
});

// Contrôle d'accès simple : admin/staff, propriétaire ou assigné.
function canAccessDossierFiche(dossier, user) {
  const isStaff = ['admin', 'superadmin', 'assistant', 'secretaire', 'juriste'].includes(user.role);
  const ownerId = dossier.user ? (dossier.user._id || dossier.user).toString() : null;
  const isOwner = ownerId && ownerId === user.id.toString();
  const assignedId = dossier.assignedTo ? (dossier.assignedTo._id || dossier.assignedTo).toString() : null;
  const isAssigned = assignedId && assignedId === user.id.toString();
  const isTransmittedPartenaire = user.role === 'partenaire' &&
    Array.isArray(dossier.transmittedTo) &&
    dossier.transmittedTo.some((t) => {
      const pid = t.partenaire ? (t.partenaire._id || t.partenaire).toString() : null;
      return pid === user.id.toString();
    });
  return isStaff || isOwner || isAssigned || isTransmittedPartenaire;
}

// @route   GET /api/user/dossiers/:id/fiches
// @desc    Demandes de fiches + fiches remplies d'un dossier
router.get('/:id/fiches', async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id).select('user assignedTo transmittedTo');
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    const FicheRequest = require('../models/FicheRequest');
    const FicheConstitution = require('../models/FicheConstitution');
    const PieceRequest = require('../models/PieceRequest');
    const FicheInvite = require('../models/FicheInvite');
    const requests = await FicheRequest.find({ dossier: dossier._id }).sort({ createdAt: -1 }).lean();
    const fiches = await FicheConstitution.find({ dossier: dossier._id }).select('typeFiche titre createdAt viaGuestLink').sort({ createdAt: -1 }).lean();
    const pieces = await PieceRequest.find({ dossier: dossier._id, statut: { $ne: 'annulee' } }).sort({ createdAt: 1 }).lean();
    const invites = await FicheInvite.find({ dossier: dossier._id, revokedAt: null }).select('personne personneEmail invitationEmailSentAt token').sort({ createdAt: 1 }).lean();
    return res.json({ success: true, requests, fiches, pieces, invites });
  } catch (error) {
    console.error('Erreur liste fiches:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   POST /api/user/dossiers/:id/fiche-invites/:inviteId/resend
// @desc    Renvoyer l'e-mail d'invitation d'un associé (bouton « Renvoyer »)
router.post('/:id/fiche-invites/:inviteId/resend', async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id).select('user assignedTo transmittedTo');
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    const { resendAssocieInvitation } = require('../fiches/associeInvitations');
    const r = await resendAssocieInvitation(dossier._id, req.params.inviteId, { origin: req.body && req.body.origin });
    if (!r.ok) {
      const message = r.error === 'no_email' ? 'Aucune adresse e-mail pour cette invitation.'
        : r.error === 'not_found' ? 'Invitation introuvable.'
        : "L'envoi de l'e-mail a échoué.";
      return res.status(r.error === 'not_found' ? 404 : 400).json({ success: false, message });
    }
    return res.json({ success: true, sentAt: r.sentAt });
  } catch (error) {
    console.error('Erreur renvoi invitation:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   POST /api/user/dossiers/:id/fiche-requests/:reqId/remplir
// @desc    (Propriétaire) Remplir une fiche demandée → enregistre les données + PDF
router.post('/:id/fiche-requests/:reqId/remplir', async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id);
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    const FicheRequest = require('../models/FicheRequest');
    const FicheConstitution = require('../models/FicheConstitution');
    const fr = await FicheRequest.findOne({ _id: req.params.reqId, dossier: dossier._id });
    if (!fr) return res.status(404).json({ success: false, message: 'Demande de fiche introuvable' });
    const { getSchema } = require('../fiches/registry');
    const schema = getSchema(fr.typeFiche);
    const fiche = await FicheConstitution.create({
      dossier: dossier._id, typeFiche: fr.typeFiche, titre: (schema && schema.titre) || fr.titre,
      data: (req.body && req.body.data) || {}, filledBy: req.user.id,
    });
    fr.statut = 'remplie'; fr.fiche = fiche._id; fr.remplieAt = new Date();
    await fr.save();

    // Enregistrer le PDF de la fiche comme document du dossier (best-effort).
    try {
      const { persistFichePdfAsDocument } = require('../fiches/persistFichePdf');
      const doc = await persistFichePdfAsDocument(fiche, dossier, dossier.user || req.user.id);
      fiche.document = doc._id; await fiche.save();
    } catch (e) { console.error('⚠️ PDF fiche → document:', e.message || e); }

    // Générer la checklist de constitution (états civils, pièces d'identité, casiers/déclarations).
    try {
      const { ensureConstitutionChecklist } = require('../fiches/checklist');
      await ensureConstitutionChecklist(dossier._id, schema, fiche.data, req.user.id);
    } catch (e) { console.error('⚠️ Génération checklist constitution:', e.message || e); }

    // Inviter par e-mail chaque associé dont l'adresse est renseignée (best-effort).
    let invitationsSent = 0;
    try {
      const { sendAssocieInvitations } = require('../fiches/associeInvitations');
      const inv = await sendAssocieInvitations(dossier._id, schema, fiche.data, {
        origin: req.body && req.body.origin, requestedBy: req.user.id,
      });
      invitationsSent = (inv && inv.sent) || 0;
    } catch (e) { console.error('⚠️ Invitations associés:', e.message || e); }

    // Notifier l'équipe.
    try {
      const admins = await User.find({ role: { $in: ADMIN_NOTIFY_ROLES }, isActive: true }).select('_id');
      for (const adm of admins) {
        await createNotification(adm._id, 'document_received', 'Fiche remplie',
          `Le demandeur a rempli « ${fiche.titre} » sur le dossier « ${dossier.titre || ''} ».`,
          '/admin/dossiers', { dossierId: dossier._id.toString(), ficheId: fiche._id.toString() });
      }
    } catch (e) { console.error('⚠️ Notif fiche remplie:', e.message || e); }

    return res.status(201).json({ success: true, message: 'Fiche enregistrée.', invitationsSent, fiche: { id: fiche._id, typeFiche: fiche.typeFiche, titre: fiche.titre } });
  } catch (error) {
    console.error('Erreur remplissage fiche:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur', error: error.message });
  }
});

// @route   POST /api/user/dossiers/:id/etat-civil-request
// @desc    Ajouter une fiche d'état civil pour une personne supplémentaire
router.post('/:id/etat-civil-request', async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id).select('user assignedTo transmittedTo');
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    const FicheRequest = require('../models/FicheRequest');
    const { getSchema } = require('../fiches/registry');
    const ec = getSchema('etat_civil');
    const nom = String((req.body && req.body.pourPersonne) || '').trim();
    const fr = await FicheRequest.create({
      dossier: dossier._id, typeFiche: 'etat_civil',
      titre: nom ? `${ec.titre} - ${nom}` : ec.titre, pourPersonne: nom, requestedBy: req.user.id,
    });
    return res.status(201).json({ success: true, ficheRequest: fr });
  } catch (error) {
    console.error('Erreur ajout état civil:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   POST /api/user/dossiers/:id/piece-requests
// @desc    Ajouter une pièce à fournir (document à téléverser)
router.post('/:id/piece-requests', async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id).select('user assignedTo transmittedTo');
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    const PieceRequest = require('../models/PieceRequest');
    const natures = ['identite', 'casier', 'statuts', 'procuration', 'autre'];
    // Accepte une pièce unique (libelle/nature/pourPersonne) ou plusieurs (pieces[]).
    const raw = Array.isArray(req.body && req.body.pieces) && req.body.pieces.length
      ? req.body.pieces
      : [{ libelle: (req.body && req.body.libelle) || '', nature: (req.body && req.body.nature) || '', pourPersonne: (req.body && req.body.pourPersonne) || '' }];
    const items = raw
      .map((p) => ({
        libelle: String((p && p.libelle) || '').trim(),
        nature: natures.includes(p && p.nature) ? p.nature : 'autre',
        pourPersonne: String((p && p.pourPersonne) || '').trim(),
      }))
      .filter((p) => p.libelle);
    if (items.length === 0) return res.status(400).json({ success: false, message: 'Aucune pièce valide.' });
    const created = [];
    for (const it of items) {
      const piece = await PieceRequest.create({ dossier: dossier._id, ...it, createdBy: req.user.id });
      created.push(piece);
    }
    return res.status(201).json({ success: true, pieces: created });
  } catch (error) {
    console.error('Erreur ajout pièce:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   POST /api/user/dossiers/:id/piece-requests/:pieceId/fournir
// @desc    Téléverser le document d'une pièce à fournir
router.post('/:id/piece-requests/:pieceId/fournir', (req, res, next) => {
  pieceUpload.upload.single('document')(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, message: err.message || 'Fichier invalide.' });
    next();
  });
}, async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id).select('user assignedTo transmittedTo');
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    if (!req.file) return res.status(400).json({ success: false, message: 'Aucun fichier.' });
    const PieceRequest = require('../models/PieceRequest');
    const piece = await PieceRequest.findOne({ _id: req.params.pieceId, dossier: dossier._id });
    if (!piece) return res.status(404).json({ success: false, message: 'Pièce introuvable.' });
    const ownerUserId = dossier.user || req.user.id;
    let doc;
    try {
      doc = await pieceUpload.persistDocumentForDossier(req.file, { dossierId: dossier._id, ownerUserId, contributorName: piece.pourPersonne, nom: piece.libelle });
    } catch (e) {
      return res.status(503).json({ success: false, message: 'Enregistrement du fichier impossible. Réessayez.' });
    }
    piece.statut = 'fourni'; piece.document = doc._id; piece.fourniAt = new Date();
    await piece.save();
    return res.status(201).json({ success: true, message: 'Pièce transmise.' });
  } catch (error) {
    console.error('Erreur dépôt pièce:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   PATCH /api/user/dossiers/:id/piece-requests/:pieceId/validation
// @desc    (Équipe) Valider / refuser une pièce fournie
router.patch('/:id/piece-requests/:pieceId/validation', authorize('admin', 'superadmin', 'assistant', 'secretaire', 'juriste'), async (req, res) => {
  try {
    const statut = String((req.body && req.body.statut) || '').trim();
    if (!['en_attente', 'valide', 'refuse'].includes(statut)) return res.status(400).json({ success: false, message: 'Statut invalide.' });
    const PieceRequest = require('../models/PieceRequest');
    const piece = await PieceRequest.findOne({ _id: req.params.pieceId, dossier: req.params.id });
    if (!piece) return res.status(404).json({ success: false, message: 'Pièce introuvable.' });
    piece.validationStatus = statut;
    piece.validationMotif = statut === 'refuse' ? String((req.body && req.body.motif) || '').trim().slice(0, 1000) : '';
    if (statut === 'refuse') piece.statut = 'a_fournir'; // à redéposer
    await piece.save();
    return res.json({ success: true, piece: { id: String(piece._id), validationStatus: piece.validationStatus, validationMotif: piece.validationMotif } });
  } catch (error) {
    console.error('Erreur validation pièce:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   PATCH /api/user/dossiers/:id/fiche-requests/:reqId/validation
// @desc    (Équipe) Valider / refuser une fiche remplie
router.patch('/:id/fiche-requests/:reqId/validation', authorize('admin', 'superadmin', 'assistant', 'secretaire', 'juriste'), async (req, res) => {
  try {
    const statut = String((req.body && req.body.statut) || '').trim();
    if (!['en_attente', 'valide', 'refuse'].includes(statut)) return res.status(400).json({ success: false, message: 'Statut invalide.' });
    const FicheRequest = require('../models/FicheRequest');
    const fr = await FicheRequest.findOne({ _id: req.params.reqId, dossier: req.params.id });
    if (!fr) return res.status(404).json({ success: false, message: 'Fiche introuvable.' });
    fr.validationStatus = statut;
    fr.validationMotif = statut === 'refuse' ? String((req.body && req.body.motif) || '').trim().slice(0, 1000) : '';
    if (statut === 'refuse') fr.statut = 'a_remplir'; // à refaire
    await fr.save();
    return res.json({ success: true, ficheRequest: { id: String(fr._id), validationStatus: fr.validationStatus, validationMotif: fr.validationMotif, statut: fr.statut } });
  } catch (error) {
    console.error('Erreur validation fiche:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   DELETE /api/user/dossiers/:id/fiche-requests/:reqId
// @desc    (Équipe) Annuler une demande de fiche
router.delete('/:id/fiche-requests/:reqId', authorize('admin', 'superadmin', 'assistant', 'secretaire', 'juriste'), async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id).select('user assignedTo transmittedTo');
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    const FicheRequest = require('../models/FicheRequest');
    const req2 = await FicheRequest.findOne({ _id: req.params.reqId, dossier: dossier._id });
    if (!req2) return res.status(404).json({ success: false, message: 'Demande introuvable.' });
    req2.statut = 'annulee';
    await req2.save();
    return res.json({ success: true });
  } catch (error) {
    console.error('Erreur annulation fiche request:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   DELETE /api/user/dossiers/:id/piece-requests/:pieceId
// @desc    (Équipe) Annuler une demande de pièce
router.delete('/:id/piece-requests/:pieceId', authorize('admin', 'superadmin', 'assistant', 'secretaire', 'juriste'), async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id).select('user assignedTo transmittedTo');
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    const PieceRequest = require('../models/PieceRequest');
    const piece = await PieceRequest.findOne({ _id: req.params.pieceId, dossier: dossier._id });
    if (!piece) return res.status(404).json({ success: false, message: 'Pièce introuvable.' });
    piece.statut = 'annulee';
    await piece.save();
    return res.json({ success: true });
  } catch (error) {
    console.error('Erreur annulation pièce request:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   POST /api/user/dossiers/:id/fiche-invites
// @desc    Générer un lien d'invitation ciblé (une personne → fiches/document précis)
router.post('/:id/fiche-invites', async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id).select('user assignedTo transmittedTo');
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    const FicheInvite = require('../models/FicheInvite');
    const ids = Array.isArray(req.body && req.body.ficheRequestIds) ? req.body.ficheRequestIds : [];
    if (ids.length === 0) return res.status(400).json({ success: false, message: 'Aucune fiche sélectionnée.' });
    const token = require('crypto').randomBytes(24).toString('hex');
    const personne = String((req.body && req.body.personne) || '').trim();
    const PieceRequest = require('../models/PieceRequest');
    const pieceIds = personne
      ? (await PieceRequest.find({ dossier: dossier._id, pourPersonne: personne, statut: 'a_fournir' }).select('_id').lean()).map((p) => p._id)
      : [];
    await FicheInvite.create({
      token, dossier: dossier._id, ficheRequests: ids, pieceRequests: pieceIds, personne,
      allowUpload: (req.body && req.body.allowUpload) !== false, createdBy: req.user.id,
    });
    const frontUrl = (getPrimaryFrontendUrl() || '').replace(/\/+$/, '');
    return res.status(201).json({ success: true, token, url: `${frontUrl}/invitation/${token}` });
  } catch (error) {
    console.error('Erreur création invitation:', error);
    return res.status(500).json({ success: false, message: 'Erreur serveur' });
  }
});

// @route   GET /api/user/dossiers/:id/fiches/:ficheId/pdf
// @desc    Télécharger le PDF d'une fiche remplie
router.get('/:id/fiches/:ficheId/pdf', async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id).select('user assignedTo numero transmittedTo');
    if (!dossier) return res.status(404).json({ success: false, message: 'Dossier introuvable' });
    if (!canAccessDossierFiche(dossier, req.user)) return res.status(403).json({ success: false, message: 'Accès non autorisé' });
    const FicheConstitution = require('../models/FicheConstitution');
    const fiche = await FicheConstitution.findOne({ _id: req.params.ficheId, dossier: dossier._id }).lean();
    if (!fiche) return res.status(404).json({ success: false, message: 'Fiche introuvable' });
    const { generateFichePdf } = require('../fiches/generate');
    const buf = await generateFichePdf(fiche, { reference: dossier.numero || '' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="fiche-${fiche.typeFiche}-${String(dossier.numero || dossier._id)}.pdf"`);
    return res.send(buf);
  } catch (error) {
    console.error('Erreur PDF fiche:', error);
    if (!res.headersSent) return res.status(500).json({ success: false, message: 'Erreur serveur' });
    return undefined;
  }
});

// @route   GET /api/user/dossiers
// @desc    Récupérer tous les dossiers de l'utilisateur connecté (tous les rôles)
// @access  Private (tous les rôles authentifiés)
router.get('/', async (req, res) => {
  try {
    const targetUserId = req.user.id;
    const targetUserEmail = req.user.email;
    
    console.log('📁 Récupération des dossiers pour l\'utilisateur:', targetUserId, 'Email:', targetUserEmail, 'Rôle:', req.user.role);
    
    // Construire le filtre pour récupérer les dossiers de l'utilisateur
    const userRole = req.user.role;
    const userEmailLower = targetUserEmail ? targetUserEmail.toLowerCase() : '';
    
    let filter = {};
    
    if (userRole === 'partenaire') {
      // Les partenaires voient uniquement les dossiers qui leur sont transmis
      // Utiliser $elemMatch pour une recherche plus précise dans le tableau
      const mongoose = require('mongoose');
      const targetUserIdObj = mongoose.Types.ObjectId.isValid(targetUserId) 
        ? new mongoose.Types.ObjectId(targetUserId) 
        : targetUserId;
      
      console.log('🔍 Partenaire - targetUserId:', targetUserId, 'Type:', typeof targetUserId);
      filter = {
        'transmittedTo': {
          $elemMatch: {
            'partenaire': targetUserIdObj
          }
        }
      };
      console.log('🔍 Partenaire - Filtre avec $elemMatch:', JSON.stringify(filter));
    } else if (userRole === 'client') {
      // Clients voient leurs propres dossiers
      filter = {
        $or: [
          { user: targetUserId },
          { clientEmail: { $regex: new RegExp(`^${userEmailLower}$`, 'i') } } // Comparaison insensible à la casse
        ]
      };
    } else if (userRole === 'superadmin') {
      // Superadmin : tous les dossiers (pas de filtre)
      filter = {};
    } else {
      // Staff (admin, assistant, comptable, ...) : accès complet si la permission
      // "dossiers" est accordée, sinon accès restreint aux dossiers assignés.
      const canViewAll = await userHasPermission(req.user, 'dossiers', 'consulter');
      if (canViewAll) {
        filter = {};
      } else {
        const assignedIds = await getAssignedDossierIds(targetUserId);
        filter = {
          $or: [
            { user: targetUserId },
            { assignedTo: targetUserId },
            { teamMembers: targetUserId },
            { teamLeader: targetUserId },
            { _id: { $in: assignedIds } },
          ],
        };
      }
    }
    
    console.log('🔍 Filtre de recherche:', JSON.stringify(filter, null, 2));
    
    const dossiers = await Dossier.find(filter)
      .populate('user', 'firstName lastName email phone profilePhoto')
      .populate('createdBy', 'firstName lastName email')
      .populate('assignedTo', 'firstName lastName email role')
      .populate('transmittedTo.partenaire', 'firstName lastName email partenaireInfo')
      .populate('transmittedTo.transmittedBy', 'firstName lastName email')
      .populate('documents')
      .populate('messages')
      .sort({ createdAt: -1 });
    
    console.log('✅ Dossiers trouvés:', dossiers.length, 'pour l\'utilisateur:', targetUserEmail);
    if (userRole === 'partenaire') {
      console.log('📋 Détails des dossiers trouvés pour le partenaire:');
      dossiers.forEach((d, idx) => {
        console.log(`  ${idx + 1}. Dossier ID: ${d._id}, Titre: ${d.titre || d.numero || 'Sans titre'}`);
        if (d.transmittedTo && d.transmittedTo.length > 0) {
          d.transmittedTo.forEach((trans, tIdx) => {
            const partenaireId = trans.partenaire?._id?.toString() || trans.partenaire?.toString() || trans.partenaire;
            console.log(`     Transmission ${tIdx + 1}: partenaire=${partenaireId}, status=${trans.status}, targetUserId=${targetUserId}`);
          });
        }
      });
    }

    const dossiersOut =
      userRole === 'partenaire' ? dossiers.map((d) => sanitizeDossierForPartenaire(d)) : dossiers;

    res.json({
      success: true,
      count: dossiersOut.length,
      dossiers: dossiersOut
    });
  } catch (error) {
    console.error('Erreur lors de la récupération des dossiers:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: error.message
    });
  }
});

// @route   GET /api/user/dossiers/admin
// @desc    Récupérer tous les dossiers (équipe Ada Papers)
// @access  Private - rôles admin / équipe
router.get(
  '/admin',
  authorize('admin', 'superadmin', 'assistant', 'comptable', 'secretaire', 'juriste', 'stagiaire'),
  async (req, res) => {
  try {
    const { statut, type, categorie, userId, search } = req.query;
    
    const filter = {};
    
    if (statut) {
      filter.statut = statut;
    }
    
    if (type) {
      filter.type = type;
    }
    
    if (categorie) {
      filter.categorie = categorie;
    }
    
    if (userId) {
      filter.user = userId;
    }
    
    if (search) {
      filter.$or = [
        { titre: { $regex: search, $options: 'i' } },
        { description: { $regex: search, $options: 'i' } },
        { clientNom: { $regex: search, $options: 'i' } },
        { clientPrenom: { $regex: search, $options: 'i' } },
        { clientEmail: { $regex: search, $options: 'i' } }
      ];
    }

    // Accès restreint : un membre du staff sans la permission "dossiers" ne voit
    // que les dossiers qui lui sont assignés (assignedTo / teamMembers / teamLeader).
    if (req.user.role !== 'superadmin') {
      const canViewAll = await userHasPermission(req.user, 'dossiers', 'consulter');
      if (!canViewAll) {
        const assignedIds = await getAssignedDossierIds(req.user.id);
        const scopeFilter = {
          $or: [
            { assignedTo: req.user.id },
            { teamMembers: req.user.id },
            { teamLeader: req.user.id },
            { _id: { $in: assignedIds } },
          ],
        };
        // Combiner avec les filtres existants (dont un éventuel $or de recherche)
        if (filter.$or) {
          filter.$and = [{ $or: filter.$or }, scopeFilter];
          delete filter.$or;
        } else {
          filter.$or = scopeFilter.$or;
        }
        console.log('🔒 Accès restreint dossiers (/admin) - dossiers assignés:', assignedIds.length);
      }
    }
    
    const dossiers = await Dossier.find(filter)
      .populate('user', 'firstName lastName email phone profilePhoto')
      .populate('createdBy', 'firstName lastName email')
      .populate('assignedTo', 'firstName lastName email role')
      .sort({ isPinned: -1, pinnedAt: -1, createdAt: -1 });
    
    res.json({
      success: true,
      count: dossiers.length,
      dossiers
    });
  } catch (error) {
    console.error('Erreur lors de la récupération des dossiers:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: error.message
    });
  }
});

// @route   GET /api/user/dossiers/stats/global
// @desc    Statistiques globales (tous les dossiers du cabinet), indépendantes du
//          périmètre de l'utilisateur. Les cartes de statistiques de la page
//          /admin/dossiers doivent toujours refléter les totaux globaux, même
//          pour un admin en accès restreint (qui ne voit que ses dossiers dans la
//          liste). La classification reproduit exactement celle du front.
// @access  Private - rôles staff
router.get(
  '/stats/global',
  authorize('admin', 'superadmin', 'assistant', 'comptable', 'secretaire', 'juriste', 'stagiaire', 'visiteur'),
  async (req, res) => {
    try {
      const dossiers = await Dossier.find({})
        .select('statut estArchive estCloture isStandby user categorie')
        .lean();

      const rawStatut = (d) => String(d?.statut || '').trim();
      const isArchived = (d) => !!d?.estArchive || rawStatut(d) === 'annule';
      const isClosed = (d) => {
        if (isArchived(d)) return false;
        const s = rawStatut(d);
        return (
          !!d?.estCloture ||
          s === 'cloture' ||
          s === 'decision_favorable' ||
          s === 'decision_defavorable' ||
          s === 'gain_cause' ||
          s === 'rejet' ||
          s === 'refuse'
        );
      };

      const stats = { pending: 0, in_progress: 0, standby: 0, closed: 0, archived: 0, constitution_societe: 0, total: dossiers.length };

      for (const d of dossiers) {
        // Catégorie (indépendante du statut) : comptée pour tous les dossiers.
        if (String(d.categorie || '') === 'constitution_societe') stats.constitution_societe += 1;

        if (isArchived(d)) {
          stats.archived += 1;
          continue;
        }
        if (isClosed(d)) {
          stats.closed += 1;
          continue;
        }
        if (d.isStandby) {
          stats.standby += 1;
          continue;
        }
        const hasClient = !!d.user;
        const s = rawStatut(d);
        const initialStatut = !s || s === 'recu' || s === 'en_attente_onboarding';
        // Demande publique (visiteur) à valider = en attente, même sans compte rattaché.
        const isPublicPending = s === 'en_attente_validation';
        if (isPublicPending || (hasClient && initialStatut)) {
          stats.pending += 1;
        } else {
          stats.in_progress += 1;
        }
      }

      res.json({ success: true, stats });
    } catch (error) {
      console.error('Erreur lors du calcul des statistiques globales des dossiers:', error);
      res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: error.message,
      });
    }
  }
);

// @route   POST /api/user/dossiers
// @desc    Créer un nouveau dossier
// @access  Private
router.post(
  '/',
  [
    body('titre').optional().trim(),
    body('categorie').optional().isIn(['sejour_titres', 'contentieux_administratif', 'asile', 'regroupement_familial', 'nationalite_francaise', 'eloignement_urgence', 'constitution_societe', 'autre']),
    body('statut').optional().isIn(['recu', 'accepte', 'refuse', 'annule', 'cloture', 'en_attente_onboarding', 'en_cours_instruction', 'pieces_manquantes', 'dossier_complet', 'depose', 'reception_confirmee', 'complement_demande', 'decision_defavorable', 'communication_motifs', 'recours_preparation', 'refere_mesures_utiles', 'refere_suspension_rep', 'gain_cause', 'rejet', 'decision_favorable', 'autre', 'en_cours']),
    body('priorite').optional().isIn(['basse', 'normale', 'haute', 'urgente'])
  ],
  async (req, res) => {
    try {
      // Log du body reçu pour déboguer
      console.log('📥 POST /user/dossiers - Body reçu:', JSON.stringify(req.body, null, 2));
      
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        console.error('❌ Erreurs de validation:', JSON.stringify(errors.array(), null, 2));
        console.error('❌ Body reçu:', JSON.stringify(req.body, null, 2));
        return res.status(400).json({
          success: false,
          message: 'Erreurs de validation',
          errors: errors.array()
        });
      }

      const {
        userId,
        clientNom,
        clientPrenom,
        clientEmail,
        clientTelephone,
        titre,
        description,
        categorie,
        type,
        statut,
        priorite,
        dateEcheance,
        notes,
        assignedTo,
        rendezVousId
      } = req.body;

      const normalizedTitre = [titre, req.body?.title, req.body?.nomDossier, req.body?.nom]
        .find((v) => typeof v === 'string' && v.trim().length > 0)?.trim() || '';

      if (!normalizedTitre) {
        return res.status(400).json({
          success: false,
          message: 'Le nom du dossier est requis'
        });
      }

      // Vérifier si un utilisateur est spécifié (pour utilisateurs connectés)
      let user = null;
      let finalUserId = bodyUserId;
      if (finalUserId) {
        user = await User.findById(finalUserId);
        if (!user) {
          return res.status(404).json({
            success: false,
            message: 'Utilisateur non trouvé'
          });
        }
      }

      // Tous les champs sont optionnels - pas de validation obligatoire pour les visiteurs

      // Auto-assigner uniquement si c'est un client qui crée son propre dossier
      // Les admins/superadmins ne sont pas auto-assignés (ils créent pour des clients tiers)
      if (!finalUserId && req.user && req.user.id && req.user.role === 'client') {
        finalUserId = req.user.id;
        user = await User.findById(finalUserId);
      }

      // Vérifier si un membre de l'équipe est assigné
      let assignedUser = null;
      if (assignedTo) {
        assignedUser = await User.findById(assignedTo);
        if (!assignedUser) {
          return res.status(404).json({
            success: false,
            message: 'Membre de l\'équipe assigné non trouvé'
          });
        }
        // Vérifier que l'utilisateur assigné est un admin ou superadmin
        if (assignedUser.role !== 'admin' && assignedUser.role !== 'superadmin') {
          return res.status(400).json({
            success: false,
            message: 'Le dossier ne peut être assigné qu\'à un membre de l\'équipe (admin ou superadmin)'
          });
        }
      }

      const categorieFinale2 = categorie || 'autre';
      const dossier = await Dossier.create({
        user: finalUserId || null,
        clientNom: finalUserId ? null : clientNom,
        clientPrenom: finalUserId ? null : clientPrenom,
        clientEmail: finalUserId ? user.email : clientEmail,
        clientTelephone: finalUserId ? user.phone : clientTelephone,
        titre: normalizedTitre,
        description: description || '',
        categorie: categorieFinale2,
        type: type || '',
        statut: statut || 'recu',
        priorite: priorite || 'normale',
        dateEcheance: dateEcheance || null,
        notes: notes || '',
        suiviToken: require('crypto').randomBytes(24).toString('hex'),
        createdBy: req.user.id,
        assignedTo: assignedTo || null,
        rendezVous: rendezVousId ? [rendezVousId] : [],
        etapesSupplementaires: getDefaultEtapes(categorieFinale2, req.user.id),
      });

      if (assignedTo) {
        dossier.teamMembers = Array.from(new Set([...(dossier.teamMembers || []).map((id) => id.toString()), assignedTo.toString()]));
        await dossier.save();
      }

      // Logger l'action
      try {
        const Log = require('../models/Log');
        await Log.create({
          action: 'dossier_created',
          user: req.user.id,
          userEmail: req.user.email,
          targetUser: finalUserId || null,
          targetUserEmail: finalUserId ? user.email : clientEmail,
          description: `${req.user.email} a créé le dossier "${normalizedTitre || 'Sans titre'}" ${finalUserId ? `pour ${user.email}` : `pour ${clientNom} ${clientPrenom} (non inscrit)`}`,
          ipAddress: req.ip || req.connection.remoteAddress || req.headers['x-forwarded-for'],
          userAgent: req.get('user-agent'),
          metadata: {
            dossierId: dossier._id.toString(),
            titre: normalizedTitre,
            categorie: dossier.categorie,
            type: dossier.type,
            statut
          }
        });
      } catch (logError) {
        console.error('Erreur lors de l\'enregistrement du log:', logError);
      }

      const dossierPopulated = await Dossier.findById(dossier._id)
        .populate('user', 'firstName lastName email phone profilePhoto')
        .populate('createdBy', 'firstName lastName email');

      // Si le dossier a été créé par un client (pas un admin), notifier tous les admins
      // (robuste: si req.user n'est pas défini, mais qu'un userId client existe en entrée)
      const isClientCreator = (req.user && req.user.role === 'client') || (!req.user && user && user.role === 'client');
      if (isClientCreator) {
        try {
          const clientId = req.user ? req.user.id : user._id.toString();
          const clientEmail = req.user ? req.user.email : user.email;
          const clientFirstName = req.user ? req.user.firstName : user.firstName;
          const clientLastName = req.user ? req.user.lastName : user.lastName;
          const clientDisplayName = `${clientFirstName} ${clientLastName}`.trim() || 'Client';

          // Trouver tous les admins et superadmins
          const admins = await User.find({
            role: { $in: ['admin', 'superadmin'] },
            isActive: true
          });

          // Créer une notification pour chaque admin
          for (const admin of admins) {
            await createNotification(
              admin._id.toString(),
              'dossier_created',
              'Nouveau dossier créé par un client',
              `${clientDisplayName} (${clientEmail}) a créé un nouveau dossier : "${normalizedTitre || 'Sans titre'}"`,
              `/admin/dossiers/${dossier._id}`,
              { 
                dossierId: dossier._id.toString(), 
                titre: normalizedTitre || 'Sans titre',
                clientId,
                clientEmail
              }
            );
          }
          console.log(`✅ Notifications envoyées à ${admins.length} administrateur(s) pour le nouveau dossier`);
        } catch (notifError) {
          console.error('❌ Erreur lors de la notification des admins:', notifError);
        }
      }
      // Si le dossier a été créé par un admin, notifier le client
      else if (req.user && (req.user.role === 'admin' || req.user.role === 'superadmin')) {
        let targetUserId = finalUserId;
        
        // Si pas de userId mais on a un clientEmail, chercher l'utilisateur par email
        if (!targetUserId && clientEmail) {
          try {
            const userByEmail = await User.findOne({ email: clientEmail.toLowerCase() });
            if (userByEmail) {
              targetUserId = userByEmail._id.toString();
            }
          } catch (err) {
            console.error('Erreur lors de la recherche de l\'utilisateur par email:', err);
          }
        }
        
        // Créer la notification si on a trouvé un utilisateur
        if (targetUserId) {
          await createNotification(
            targetUserId,
            'dossier_created',
            'Nouveau dossier créé',
            `Un nouveau dossier "${normalizedTitre || 'Sans titre'}" a été créé pour vous par l'administrateur.`,
            `/client/dossiers`,
            { dossierId: dossier._id.toString(), titre: normalizedTitre || 'Sans titre' }
          );

          // NOTE métier : pas de notification client sur l'assignation du dossier.
        }
      }

      res.status(201).json({
        success: true,
        message: 'Dossier créé avec succès',
        dossier: dossierPopulated
      });
    } catch (error) {
      console.error('Erreur lors de la création du dossier:', error);
      res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: error.message
      });
    }
  }
);

// @route   GET /api/user/dossiers/:id/recap
// @desc    Récupérer le récit récapitulatif complet d'un dossier
// @access  Private (Admin, Superadmin, Partenaire avec accès au dossier, Propriétaire du dossier)
router.get('/:id/recap', protect, async (req, res) => {
  try {
    const dossierId = req.params.id;
    
    // Récupérer le dossier avec toutes les relations
    const dossier = await Dossier.findById(dossierId)
      .populate('user', 'firstName lastName email phone profilePhoto createdAt')
      .populate('createdBy', 'firstName lastName email role')
      .populate('assignedTo', 'firstName lastName email role')
      .populate('teamMembers', 'firstName lastName email role')
      .populate('teamLeader', 'firstName lastName email role')
      .populate('transmittedTo.partenaire', 'firstName lastName email partenaireInfo')
      .populate('transmittedTo.transmittedBy', 'firstName lastName email role')
      .populate('documents')
      .populate('messages')
      .populate('rendezVous');
    
    if (!dossier) {
      return res.status(404).json({
        success: false,
        message: 'Dossier non trouvé'
      });
    }
    
    // Vérifier l'accès (gérer user/assignedTo populés ou non)
    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    const ownerId = dossier.user ? (dossier.user._id || dossier.user).toString() : null;
    const isOwner = ownerId && ownerId === req.user.id.toString();
    const assignedId = dossier.assignedTo ? (dossier.assignedTo._id || dossier.assignedTo).toString() : null;
    const isAssigned = assignedId && assignedId === req.user.id.toString();
    const isTeamMember = dossier.teamMembers && dossier.teamMembers.some(
      m => m._id.toString() === req.user.id.toString()
    );
    const isPartenaire = req.user.role === 'partenaire';
    const isTransmittedToPartenaire = isPartenaire && dossier.transmittedTo && dossier.transmittedTo.some(
      t => {
        if (!t.partenaire) return false;
        const partenaireId = t.partenaire._id ? t.partenaire._id.toString() : t.partenaire.toString();
        // Le partenaire a accès au dossier tant qu'il lui a été transmis,
        // même si la transmission a été précédemment refusée
        return partenaireId === req.user.id.toString();
      }
    );
    
    if (!isAdmin && !isOwner && !isAssigned && !isTeamMember && !isTransmittedToPartenaire) {
      return res.status(403).json({
        success: false,
        message: 'Accès non autorisé à ce dossier'
      });
    }
    
    // Récupérer les données complémentaires
    const Document = require('../models/Document');
    const Task = require('../models/Task');
    const MessageInterne = require('../models/MessageInterne');
    const RendezVous = require('../models/RendezVous');
    const DocumentRequest = require('../models/DocumentRequest');
    const Log = require('../models/Log');
    
    // Documents
    const documents = await Document.find({ dossierId: dossierId })
      .populate('user', 'firstName lastName email profilePhoto')
      .sort({ createdAt: -1 });
    
    // Tâches
    const tasks = await Task.find({ dossier: dossierId })
      .populate('createdBy', 'firstName lastName email role')
      .populate('assignedTo', 'firstName lastName email role')
      .populate('completedBy', 'firstName lastName email role')
      .sort({ createdAt: -1 });
    
    // Messages
    const messages = await MessageInterne.find({ dossierId: dossierId })
      .populate('expediteur', 'firstName lastName email role')
      .populate('destinataires', 'firstName lastName email role')
      .sort({ createdAt: -1 });
    
    // Rendez-vous
    const rendezVous = await RendezVous.find({ dossierId: dossierId })
      .populate('client', 'firstName lastName email')
      .populate('createdBy', 'firstName lastName email role')
      .sort({ date: -1 });
    
    // Demandes de documents
    const documentRequests = await DocumentRequest.find({ dossier: dossierId })
      .populate('requestedBy', 'firstName lastName email role')
      .populate('requestedFrom', 'firstName lastName email role')
      .populate('document')
      .sort({ createdAt: -1 });
    
    // Historique (logs)
    const logs = await Log.find({
      $or: [
        { 'metadata.dossierId': dossierId },
        { description: { $regex: dossierId, $options: 'i' } }
      ]
    })
      .populate('user', 'firstName lastName email role profilePhoto')
      .sort({ createdAt: -1 });
    
    // Calculer les statistiques
    const now = new Date();
    const createdAt = new Date(dossier.createdAt);
    const dureeTraitement = Math.floor((now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24));
    
    // Construire le récit récapitulatif
    const recap = {
      dossier: {
        numero: dossier.numero,
        titre: dossier.titre,
        description: dossier.description,
        champsFormulaire: Array.isArray(dossier.champsFormulaire) ? dossier.champsFormulaire : [],
        recommandations: Array.isArray(dossier.recommandations) ? dossier.recommandations : [],
        categorie: dossier.categorie,
        type: dossier.type,
        statut: dossier.statut,
        priorite: dossier.priorite,
        dateEcheance: dossier.dateEcheance,
        motifRefus: dossier.motifRefus,
        notes: dossier.notes,
        createdAt: dossier.createdAt,
        updatedAt: dossier.updatedAt
      },
      client: dossier.user ? {
        nom: `${dossier.user.firstName || ''} ${dossier.user.lastName || ''}`.trim(),
        email: dossier.user.email,
        telephone: dossier.user.phone,
        inscritDepuis: dossier.user.createdAt
      } : {
        nom: `${dossier.clientPrenom || ''} ${dossier.clientNom || ''}`.trim(),
        email: dossier.clientEmail,
        telephone: dossier.clientTelephone,
        inscritDepuis: null
      },
      equipe: {
        createur: dossier.createdBy ? {
          nom: `${dossier.createdBy.firstName || ''} ${dossier.createdBy.lastName || ''}`.trim(),
          email: dossier.createdBy.email,
          role: dossier.createdBy.role
        } : null,
        chefEquipe: dossier.teamLeader ? {
          nom: `${dossier.teamLeader.firstName || ''} ${dossier.teamLeader.lastName || ''}`.trim(),
          email: dossier.teamLeader.email,
          role: dossier.teamLeader.role
        } : null,
        membres: dossier.teamMembers ? dossier.teamMembers.map(m => ({
          nom: `${m.firstName || ''} ${m.lastName || ''}`.trim(),
          email: m.email,
          role: m.role
        })) : [],
        assigneA: dossier.assignedTo ? {
          nom: `${dossier.assignedTo.firstName || ''} ${dossier.assignedTo.lastName || ''}`.trim(),
          email: dossier.assignedTo.email,
          role: dossier.assignedTo.role
        } : null
      },
      documents: {
        total: documents.length,
        liste: documents.map(doc => ({
          nom: doc.nom,
          type: doc.typeMime || doc.categorie,
          taille: doc.taille,
          description: doc.description,
          uploadPar: doc.user ? `${doc.user.firstName || ''} ${doc.user.lastName || ''}`.trim() : 'Inconnu',
          dateUpload: doc.createdAt
        }))
      },
      documentRequests: {
        total: documentRequests.length,
        enAttente: documentRequests.filter(r => r.status === 'pending').length,
        recus: documentRequests.filter(r => r.status === 'received').length,
        liste: documentRequests.map(req => ({
          type: req.documentTypeLabel,
          demandePar: req.requestedBy ? `${req.requestedBy.firstName || ''} ${req.requestedBy.lastName || ''}`.trim() : 'Inconnu',
          demandeA: req.requestedFrom ? `${req.requestedFrom.firstName || ''} ${req.requestedFrom.lastName || ''}`.trim() : 'Inconnu',
          statut: req.status,
          message: req.message,
          dateDemande: req.createdAt,
          dateReception: req.receivedAt
        }))
      },
      taches: {
        total: tasks.length,
        enCours: tasks.filter(t => t.statut !== 'termine' && t.statut !== 'annule' && !t.effectue).length,
        terminees: tasks.filter(t => t.statut === 'termine' || t.effectue).length,
        liste: tasks.map(task => ({
          titre: task.titre,
          description: task.description,
          statut: task.statut,
          priorite: task.priorite,
          creePar: task.createdBy ? `${task.createdBy.firstName || ''} ${task.createdBy.lastName || ''}`.trim() : 'Inconnu',
          assigneA: task.assignedTo ? task.assignedTo.map(u => `${u.firstName || ''} ${u.lastName || ''}`.trim()).join(', ') : 'Non assigné',
          dateEcheance: task.dateEcheance,
          dateCreation: task.dateDebut || task.createdAt,
          dateCompletion: task.dateEffectue || task.dateFin,
          completePar: task.completedBy ? `${task.completedBy.firstName || ''} ${task.completedBy.lastName || ''}`.trim() : null
        }))
      },
      messages: {
        total: messages.length,
        liste: messages.slice(0, 10).map(msg => ({
          sujet: msg.sujet,
          expediteur: msg.expediteur ? `${msg.expediteur.firstName || ''} ${msg.expediteur.lastName || ''}`.trim() : 'Inconnu',
          destinataires: msg.destinataires ? msg.destinataires.map(d => `${d.firstName || ''} ${d.lastName || ''}`.trim()).join(', ') : 'Non spécifié',
          date: msg.createdAt
        }))
      },
      rendezVous: {
        total: rendezVous.length,
        passes: rendezVous.filter(r => new Date(r.date) < now).length,
        aVenir: rendezVous.filter(r => new Date(r.date) >= now).length,
        liste: rendezVous.map(rv => ({
          date: rv.date,
          heure: rv.heure,
          statut: rv.statut,
          type: rv.type,
          notes: rv.notes
        }))
      },
      transmissions: dossier.transmittedTo ? dossier.transmittedTo.map(trans => ({
        partenaire: trans.partenaire ? {
          nom: trans.partenaire.partenaireInfo?.nomOrganisme || `${trans.partenaire.firstName || ''} ${trans.partenaire.lastName || ''}`.trim(),
          email: trans.partenaire.email
        } : null,
        transmisPar: trans.transmittedBy ? `${trans.transmittedBy.firstName || ''} ${trans.transmittedBy.lastName || ''}`.trim() : 'Inconnu',
        dateTransmission: trans.transmittedAt,
        statut: trans.status,
        accepte: trans.acknowledged,
        dateAcceptation: trans.acknowledgedAt,
        notes: trans.notes
      })) : [],
      historique: logs.slice(0, 20).map(log => ({
        action: log.action,
        description: log.description,
        utilisateur: log.user ? `${log.user.firstName || ''} ${log.user.lastName || ''}`.trim() : 'Inconnu',
        date: log.createdAt,
        details: log.metadata
      })),
      complementsRecit: (dossier.complementsRecit || []).map(c => ({
        _id: c._id,
        addedBy: c.addedBy ? c.addedBy.toString() : null,
        addedAt: c.addedAt,
        authorName: c.authorName || 'Inconnu',
        role: c.role || '',
        title: c.title || '',
        text: c.text
      })),
      statistiques: {
        dureeTraitement: dureeTraitement,
        joursDepuisCreation: dureeTraitement,
        joursDepuisDerniereMAJ: dossier.updatedAt ? Math.floor((now.getTime() - new Date(dossier.updatedAt).getTime()) / (1000 * 60 * 60 * 24)) : 0,
        nombreModifications: logs.filter(l => l.action === 'dossier_updated').length,
        nombreChangementsStatut: logs.filter(l => l.metadata?.newStatut).length
      }
    };
    
    res.json({
      success: true,
      recap,
      currentUserId: req.user.id
    });
  } catch (error) {
    console.error('Erreur lors de la génération du récit récapitulatif:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: error.message
    });
  }
});

// Helper : vérifier si l'utilisateur peut modifier les compléments du récit (client, créateur, admin, partenaire, assigné, membre équipe)
function canEditRecapComplements(dossier, user) {
  const uid = (user && user.id ? user.id : user).toString();
  const role = user && user.role ? user.role : '';
  if (role === 'admin' || role === 'superadmin') return true;
  const ownerId = dossier.user ? (dossier.user._id || dossier.user).toString() : null;
  const isOwner = ownerId && ownerId === uid;
  const createdById = dossier.createdBy ? (dossier.createdBy._id || dossier.createdBy).toString() : null;
  const isCreatedBy = createdById && createdById === uid;
  const assignedId = dossier.assignedTo ? (dossier.assignedTo._id || dossier.assignedTo).toString() : null;
  const isAssigned = assignedId && assignedId === uid;
  const isTeamMember = dossier.teamMembers && dossier.teamMembers.some(m => (m._id || m).toString() === uid);
  const isPartenaire = dossier.transmittedTo && dossier.transmittedTo.some(t => {
    const pid = t.partenaire ? (t.partenaire._id || t.partenaire).toString() : null;
    return pid === uid;
  });
  return isOwner || isCreatedBy || isAssigned || isTeamMember || isPartenaire;
}

// @route   POST /api/user/dossiers/:id/recap/complements
// @desc    Ajouter un complément au récit (client, créateur, admin, partenaire)
// @access  Private
router.post('/:id/recap/complements', protect, async (req, res) => {
  try {
    const dossierId = req.params.id;
    const { text, title } = req.body;
    if (!text || !String(text).trim()) {
      return res.status(400).json({ success: false, message: 'Le texte du complément est requis.' });
    }
    const dossier = await Dossier.findById(dossierId)
      .populate('user', 'firstName lastName profilePhoto')
      .populate('createdBy', 'firstName lastName role')
      .populate('assignedTo', 'firstName lastName role')
      .populate('teamMembers', 'firstName lastName role')
      .populate('transmittedTo.partenaire', 'firstName lastName partenaireInfo');
    if (!dossier) {
      return res.status(404).json({ success: false, message: 'Dossier non trouvé' });
    }
    const canEdit = canEditRecapComplements(dossier, req.user);
    if (!canEdit) {
      return res.status(403).json({ success: false, message: 'Vous n\'êtes pas autorisé à ajouter un complément à ce dossier.' });
    }
    const authorName = `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email || 'Inconnu';
    const role = req.user.role || '';
    const complement = {
      addedBy: req.user.id,
      addedAt: new Date(),
      authorName,
      role,
      title: title != null ? String(title).trim().slice(0, 200) : '',
      text: String(text).trim()
    };
    if (!dossier.complementsRecit) dossier.complementsRecit = [];
    dossier.complementsRecit.push(complement);
    await dossier.save();
    const added = dossier.complementsRecit[dossier.complementsRecit.length - 1];

    // Notifications : client + partenaires/admin concernés
    try {
      const modifier = req.user;
      const dossierTitle = dossier.titre || dossier.numero || 'Votre dossier';
      const baseMessage = `Une nouvelle explication a été ajoutée au dossier "${dossierTitle}" par ${authorName}.`;
      const lienClient = `/client/dossiers/${dossier._id.toString()}/recap`;
      const lienAdmin = `/admin/dossiers/${dossier._id.toString()}/recap`;
      const lienPartenaire = `/partenaire/dossiers/${dossier._id.toString()}/recap`;

      // 1. Notifier le client (propriétaire) si ce n'est pas lui qui parle
      if (dossier.user) {
        const clientId = dossier.user._id ? dossier.user._id.toString() : dossier.user.toString();
        if (clientId !== req.user.id.toString()) {
          await createNotification(
            clientId,
            'dossier_updated',
            'Nouvelle explication sur votre dossier',
            baseMessage,
            lienClient,
            { dossierId: dossier._id.toString(), complementId: added._id.toString(), source: 'complementsRecit' }
          );
        }
      }

      // 2. Notifier les partenaires à qui le dossier est transmis
      if (Array.isArray(dossier.transmittedTo) && dossier.transmittedTo.length > 0) {
        for (const trans of dossier.transmittedTo) {
          const part = trans.partenaire;
          const partenaireId = part?._id ? part._id.toString() : part?.toString();
          if (partenaireId && partenaireId !== req.user.id.toString()) {
            await createNotification(
              partenaireId,
              'dossier_updated',
              'Nouvelle explication sur un dossier transmis',
              baseMessage,
              lienPartenaire,
              { dossierId: dossier._id.toString(), complementId: added._id.toString(), source: 'complementsRecit' }
            );
          }
        }
      }

      // 3. Notifier l'admin assigné le cas échéant (si ce n'est pas lui)
      if (dossier.assignedTo) {
        const assignedId = dossier.assignedTo._id ? dossier.assignedTo._id.toString() : dossier.assignedTo.toString();
        if (assignedId !== req.user.id.toString()) {
          await createNotification(
            assignedId,
            'dossier_updated',
            'Nouvelle explication sur un dossier',
            baseMessage,
            lienAdmin,
            { dossierId: dossier._id.toString(), complementId: added._id.toString(), source: 'complementsRecit' }
          );
        }
      }
    } catch (notifyError) {
      console.error('Erreur lors de la création des notifications pour complément récit:', notifyError);
    }

    return res.status(201).json({
      success: true,
      message: 'Complément ajouté.',
      complement: {
        _id: added._id,
        addedAt: added.addedAt,
        authorName: added.authorName,
        role: added.role,
        title: added.title || '',
        text: added.text
      }
    });
  } catch (error) {
    console.error('Erreur ajout complément récit:', error);
    res.status(500).json({ success: false, message: 'Erreur serveur', error: error.message });
  }
});

// @route   PATCH /api/user/dossiers/:id/recap/complements/:complementId
// @desc    Modifier un complément (auteur du complément ou admin)
// @access  Private
router.patch('/:id/recap/complements/:complementId', protect, async (req, res) => {
  try {
    const { id: dossierId, complementId } = req.params;
    const { text, title } = req.body;
    if (!text || !String(text).trim()) {
      return res.status(400).json({ success: false, message: 'Le texte du complément est requis.' });
    }
    const dossier = await Dossier.findById(dossierId)
      .populate('user', 'firstName lastName profilePhoto')
      .populate('createdBy', 'firstName lastName role')
      .populate('assignedTo', 'firstName lastName role')
      .populate('teamMembers', 'firstName lastName role')
      .populate('transmittedTo.partenaire', 'firstName lastName partenaireInfo');
    if (!dossier) {
      return res.status(404).json({ success: false, message: 'Dossier non trouvé' });
    }
    const canEdit = canEditRecapComplements(dossier, req.user);
    if (!canEdit) {
      return res.status(403).json({ success: false, message: 'Non autorisé.' });
    }
    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    const comp = (dossier.complementsRecit || []).find(c => (c._id || c).toString() === complementId);
    if (!comp) {
      return res.status(404).json({ success: false, message: 'Complément non trouvé.' });
    }
    const isAuthor = (comp.addedBy || comp).toString() === req.user.id.toString();
    if (!isAuthor && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Seul l\'auteur du complément ou un administrateur peut le modifier.' });
    }
    comp.text = String(text).trim();
    if (title !== undefined) {
      comp.title = String(title).trim().slice(0, 200);
    }
    await dossier.save();
    return res.json({
      success: true,
      message: 'Complément mis à jour.',
      complement: {
        _id: comp._id,
        addedAt: comp.addedAt,
        authorName: comp.authorName,
        role: comp.role,
        title: comp.title || '',
        text: comp.text
      }
    });
  } catch (error) {
    console.error('Erreur modification complément récit:', error);
    res.status(500).json({ success: false, message: 'Erreur serveur', error: error.message });
  }
});

// @route   DELETE /api/user/dossiers/:id/recap/complements/:complementId
// @desc    Supprimer un complément (auteur du complément ou admin)
// @access  Private
router.delete('/:id/recap/complements/:complementId', protect, async (req, res) => {
  try {
    const { id: dossierId, complementId } = req.params;
    const dossier = await Dossier.findById(dossierId)
      .populate('user', 'firstName lastName profilePhoto')
      .populate('createdBy', 'firstName lastName role')
      .populate('assignedTo', 'firstName lastName role')
      .populate('teamMembers', 'firstName lastName role')
      .populate('transmittedTo.partenaire', 'firstName lastName partenaireInfo');
    if (!dossier) {
      return res.status(404).json({ success: false, message: 'Dossier non trouvé' });
    }
    const canEdit = canEditRecapComplements(dossier, req.user);
    if (!canEdit) {
      return res.status(403).json({ success: false, message: 'Non autorisé.' });
    }
    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    const index = (dossier.complementsRecit || []).findIndex(c => (c._id || c).toString() === complementId);
    if (index === -1) {
      return res.status(404).json({ success: false, message: 'Complément non trouvé.' });
    }
    const comp = dossier.complementsRecit[index];
    const isAuthor = (comp.addedBy || comp).toString() === req.user.id.toString();
    if (!isAuthor && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Seul l\'auteur du complément ou un administrateur peut le supprimer.' });
    }
    dossier.complementsRecit.splice(index, 1);
    await dossier.save();
    return res.json({ success: true, message: 'Complément supprimé.' });
  } catch (error) {
    console.error('Erreur suppression complément récit:', error);
    res.status(500).json({ success: false, message: 'Erreur serveur', error: error.message });
  }
});

// @route   GET /api/user/dossiers/:id/recap/pdf
// @desc    Générer et télécharger le récit récapitulatif en PDF
// @access  Private (Admin, Superadmin, Partenaire avec accès au dossier, Propriétaire du dossier)
router.get('/:id/recap/pdf', protect, async (req, res) => {
  try {
    const dossierId = req.params.id;
    
    // Récupérer le dossier avec toutes les relations (même logique que /recap)
    const dossier = await Dossier.findById(dossierId)
      .populate('user', 'firstName lastName email phone profilePhoto createdAt')
      .populate('createdBy', 'firstName lastName email role')
      .populate('assignedTo', 'firstName lastName email role')
      .populate('teamMembers', 'firstName lastName email role')
      .populate('teamLeader', 'firstName lastName email role')
      .populate('transmittedTo.partenaire', 'firstName lastName email partenaireInfo')
      .populate('transmittedTo.transmittedBy', 'firstName lastName email role')
      .populate('documents')
      .populate('messages')
      .populate('rendezVous');
    
    if (!dossier) {
      return res.status(404).json({
        success: false,
        message: 'Dossier non trouvé'
      });
    }
    
    // Vérifier l'accès (même logique que /recap, gérer user/assignedTo populés ou non)
    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    const ownerIdPdf = dossier.user ? (dossier.user._id || dossier.user).toString() : null;
    const isOwner = ownerIdPdf && ownerIdPdf === req.user.id.toString();
    const assignedIdPdf = dossier.assignedTo ? (dossier.assignedTo._id || dossier.assignedTo).toString() : null;
    const isAssigned = assignedIdPdf && assignedIdPdf === req.user.id.toString();
    const isTeamMember = dossier.teamMembers && dossier.teamMembers.some(
      m => m._id.toString() === req.user.id.toString()
    );
    const isPartenaire = req.user.role === 'partenaire';
    const isTransmittedToPartenaire = isPartenaire && dossier.transmittedTo && dossier.transmittedTo.some(
      t => {
        if (!t.partenaire) return false;
        const partenaireId = t.partenaire._id ? t.partenaire._id.toString() : t.partenaire.toString();
        // Le partenaire a accès aux données détaillées du dossier
        // tant que le dossier lui a été transmis, quel que soit le statut
        return partenaireId === req.user.id.toString();
      }
    );
    
    if (!isAdmin && !isOwner && !isAssigned && !isTeamMember && !isTransmittedToPartenaire) {
      return res.status(403).json({
        success: false,
        message: 'Accès non autorisé à ce dossier'
      });
    }
    
    // Récupérer les données complémentaires
    const Document = require('../models/Document');
    const Task = require('../models/Task');
    const MessageInterne = require('../models/MessageInterne');
    const RendezVous = require('../models/RendezVous');
    const DocumentRequest = require('../models/DocumentRequest');
    const Log = require('../models/Log');
    
    const [documents, tasks, messages, rendezVous, documentRequests, logs] = await Promise.all([
      Document.find({ dossierId: dossierId }).populate('user', 'firstName lastName email profilePhoto').sort({ createdAt: -1 }),
      Task.find({ dossier: dossierId }).populate('createdBy', 'firstName lastName email role').populate('assignedTo', 'firstName lastName email role').populate('completedBy', 'firstName lastName email role').sort({ createdAt: -1 }),
      MessageInterne.find({ dossierId: dossierId }).populate('expediteur', 'firstName lastName email role').populate('destinataires', 'firstName lastName email role').sort({ createdAt: -1 }),
      RendezVous.find({ dossierId: dossierId }).populate('client', 'firstName lastName email').populate('createdBy', 'firstName lastName email role').sort({ date: -1 }),
      DocumentRequest.find({ dossier: dossierId }).populate('requestedBy', 'firstName lastName email role').populate('requestedFrom', 'firstName lastName email role').populate('document').sort({ createdAt: -1 }),
      Log.find({
        $or: [
          { 'metadata.dossierId': dossierId },
          { description: { $regex: dossierId, $options: 'i' } }
        ]
      }).populate('user', 'firstName lastName email role profilePhoto').sort({ createdAt: -1 })
    ]);
    
    // Construire le récit récapitulatif (même structure que /recap)
    const now = new Date();
    const createdAt = new Date(dossier.createdAt);
    const dureeTraitement = Math.floor((now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24));
    
    const recap = {
      dossier: {
        numero: dossier.numero,
        titre: dossier.titre,
        description: dossier.description,
        champsFormulaire: Array.isArray(dossier.champsFormulaire) ? dossier.champsFormulaire : [],
        recommandations: Array.isArray(dossier.recommandations) ? dossier.recommandations : [],
        categorie: dossier.categorie,
        type: dossier.type,
        statut: dossier.statut,
        priorite: dossier.priorite,
        dateEcheance: dossier.dateEcheance,
        motifRefus: dossier.motifRefus,
        notes: dossier.notes,
        createdAt: dossier.createdAt,
        updatedAt: dossier.updatedAt
      },
      client: dossier.user ? {
        nom: `${dossier.user.firstName || ''} ${dossier.user.lastName || ''}`.trim(),
        email: dossier.user.email,
        telephone: dossier.user.phone,
        inscritDepuis: dossier.user.createdAt
      } : {
        nom: `${dossier.clientPrenom || ''} ${dossier.clientNom || ''}`.trim(),
        email: dossier.clientEmail,
        telephone: dossier.clientTelephone,
        inscritDepuis: null
      },
      equipe: {
        createur: dossier.createdBy ? {
          nom: `${dossier.createdBy.firstName || ''} ${dossier.createdBy.lastName || ''}`.trim(),
          email: dossier.createdBy.email,
          role: dossier.createdBy.role
        } : null,
        chefEquipe: dossier.teamLeader ? {
          nom: `${dossier.teamLeader.firstName || ''} ${dossier.teamLeader.lastName || ''}`.trim(),
          email: dossier.teamLeader.email,
          role: dossier.teamLeader.role
        } : null,
        membres: dossier.teamMembers ? dossier.teamMembers.map(m => ({
          nom: `${m.firstName || ''} ${m.lastName || ''}`.trim(),
          email: m.email,
          role: m.role
        })) : [],
        assigneA: dossier.assignedTo ? {
          nom: `${dossier.assignedTo.firstName || ''} ${dossier.assignedTo.lastName || ''}`.trim(),
          email: dossier.assignedTo.email,
          role: dossier.assignedTo.role
        } : null
      },
      documents: {
        total: documents.length,
        liste: documents.map(doc => ({
          nom: doc.nom,
          type: doc.typeMime || doc.categorie,
          taille: doc.taille,
          description: doc.description,
          uploadPar: doc.user ? `${doc.user.firstName || ''} ${doc.user.lastName || ''}`.trim() : 'Inconnu',
          dateUpload: doc.createdAt
        }))
      },
      documentRequests: {
        total: documentRequests.length,
        enAttente: documentRequests.filter(r => r.status === 'pending').length,
        recus: documentRequests.filter(r => r.status === 'received').length,
        liste: documentRequests.map(req => ({
          type: req.documentTypeLabel,
          demandePar: req.requestedBy ? `${req.requestedBy.firstName || ''} ${req.requestedBy.lastName || ''}`.trim() : 'Inconnu',
          demandeA: req.requestedFrom ? `${req.requestedFrom.firstName || ''} ${req.requestedFrom.lastName || ''}`.trim() : 'Inconnu',
          statut: req.status,
          message: req.message,
          dateDemande: req.createdAt,
          dateReception: req.receivedAt
        }))
      },
      taches: {
        total: tasks.length,
        enCours: tasks.filter(t => t.statut !== 'termine' && t.statut !== 'annule' && !t.effectue).length,
        terminees: tasks.filter(t => t.statut === 'termine' || t.effectue).length,
        liste: tasks.map(task => ({
          titre: task.titre,
          description: task.description,
          statut: task.statut,
          priorite: task.priorite,
          creePar: task.createdBy ? `${task.createdBy.firstName || ''} ${task.createdBy.lastName || ''}`.trim() : 'Inconnu',
          assigneA: task.assignedTo ? task.assignedTo.map(u => `${u.firstName || ''} ${u.lastName || ''}`.trim()).join(', ') : 'Non assigné',
          dateEcheance: task.dateEcheance,
          dateCreation: task.dateDebut || task.createdAt,
          dateCompletion: task.dateEffectue || task.dateFin,
          completePar: task.completedBy ? `${task.completedBy.firstName || ''} ${task.completedBy.lastName || ''}`.trim() : null
        }))
      },
      messages: {
        total: messages.length,
        liste: messages.slice(0, 10).map(msg => ({
          sujet: msg.sujet,
          expediteur: msg.expediteur ? `${msg.expediteur.firstName || ''} ${msg.expediteur.lastName || ''}`.trim() : 'Inconnu',
          destinataires: msg.destinataires ? msg.destinataires.map(d => `${d.firstName || ''} ${d.lastName || ''}`.trim()).join(', ') : 'Non spécifié',
          date: msg.createdAt
        }))
      },
      rendezVous: {
        total: rendezVous.length,
        passes: rendezVous.filter(r => new Date(r.date) < now).length,
        aVenir: rendezVous.filter(r => new Date(r.date) >= now).length,
        liste: rendezVous.map(rv => ({
          date: rv.date,
          heure: rv.heure,
          statut: rv.statut,
          type: rv.type,
          notes: rv.notes
        }))
      },
      transmissions: dossier.transmittedTo ? dossier.transmittedTo.map(trans => ({
        partenaire: trans.partenaire ? {
          nom: trans.partenaire.partenaireInfo?.nomOrganisme || `${trans.partenaire.firstName || ''} ${trans.partenaire.lastName || ''}`.trim(),
          email: trans.partenaire.email
        } : null,
        transmisPar: trans.transmittedBy ? `${trans.transmittedBy.firstName || ''} ${trans.transmittedBy.lastName || ''}`.trim() : 'Inconnu',
        dateTransmission: trans.transmittedAt,
        statut: trans.status,
        accepte: trans.acknowledged,
        dateAcceptation: trans.acknowledgedAt,
        notes: trans.notes
      })) : [],
      historique: logs.slice(0, 20).map(log => ({
        action: log.action,
        description: log.description,
        utilisateur: log.user ? `${log.user.firstName || ''} ${log.user.lastName || ''}`.trim() : 'Inconnu',
        date: log.createdAt,
        details: log.metadata
      })),
      complementsRecit: (dossier.complementsRecit || []).map(c => ({
        _id: c._id,
        addedBy: c.addedBy ? c.addedBy.toString() : null,
        addedAt: c.addedAt,
        authorName: c.authorName || 'Inconnu',
        role: c.role || '',
        title: c.title || '',
        text: c.text
      })),
      statistiques: {
        dureeTraitement: dureeTraitement,
        joursDepuisCreation: dureeTraitement,
        joursDepuisDerniereMAJ: dossier.updatedAt ? Math.floor((now.getTime() - new Date(dossier.updatedAt).getTime()) / (1000 * 60 * 60 * 24)) : 0,
        nombreModifications: logs.filter(l => l.action === 'dossier_updated').length,
        nombreChangementsStatut: logs.filter(l => l.metadata?.newStatut).length
      }
    };
    
    // Générer le PDF
    const { addDocumentHeader, PLATFORM_CONFIG } = require('../utils/documentHeader');
    const PDFDocument = require('pdfkit');
    const margin = 50;
    const doc = new PDFDocument({ margin, size: 'A4' });
    
    // Headers pour le téléchargement
    const filename = `Recit_Dossier_${recap.dossier.numero || dossierId}_${new Date().toISOString().split('T')[0]}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    
    // Pipe le PDF vers la réponse
    doc.pipe(res);
    
    // Ajouter l'en-tête standard Ada Papers et récupérer la position de départ du contenu
    let yPosition = addDocumentHeader(doc, { margin });
    
    // Fonction helper pour ajouter du texte avec gestion de la pagination
    const pageHeight = doc.page.height;
    const lineHeight = 15;
    const sectionSpacing = 20;
    let pageCount = 1;
    
    // Suivre les pages pour le footer
    doc.on('pageAdded', () => {
      pageCount++;
    });
    
    const addText = (text, x, y, options = {}) => {
      let currentY = y;
      if (currentY > pageHeight - 80) {
        doc.addPage();
        currentY = margin;
      }
      doc.text(text, x, currentY, options);
      // Retourner la nouvelle position Y après l'ajout du texte
      return doc.y || (currentY + lineHeight);
    };
    
    const addMultilineText = (text, x, y, options = {}) => {
      let currentY = y;
      if (currentY > pageHeight - 100) {
        doc.addPage();
        currentY = margin;
      }
      
      // Calculer approximativement le nombre de lignes nécessaires
      const textWidth = options.width || (doc.page.width - 2 * margin);
      const fontSize = doc._fontSize || 10;
      const charsPerLine = Math.floor(textWidth / (fontSize * 0.6)); // Approximation
      const lines = Math.ceil(text.length / charsPerLine) || 1;
      
      doc.text(text, x, currentY, options);
      return currentY + (lines * lineHeight);
    };
    
    const addSection = (title, y) => {
      let currentY = y;
      if (currentY > pageHeight - 100) {
        doc.addPage();
        currentY = margin;
      }
      doc.fontSize(14).font('Helvetica-Bold').fillColor('#FF6600');
      currentY = addText(title, margin, currentY);
      doc.fontSize(10).font('Helvetica').fillColor('#000000');
      currentY += lineHeight;
      return currentY;
    };
    
    // Titre principal sous l'en-tête
    yPosition = addSection('RÉCIT RÉCAPITULATIF DU DOSSIER', yPosition);
    
    // Informations du dossier
    yPosition = addSection('INFORMATIONS DU DOSSIER', yPosition);
    yPosition = addText(`Numéro : ${recap.dossier.numero || 'N/A'}`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Titre : ${recap.dossier.titre || 'Sans titre'}`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Catégorie : ${recap.dossier.categorie || 'N/A'}`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Type : ${recap.dossier.type || 'N/A'}`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Statut : ${recap.dossier.statut || 'N/A'}`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Priorité : ${recap.dossier.priorite || 'N/A'}`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Créé le : ${new Date(recap.dossier.createdAt).toLocaleDateString('fr-FR')}`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Dernière mise à jour : ${new Date(recap.dossier.updatedAt).toLocaleDateString('fr-FR')}`, margin, yPosition);
    if (recap.dossier.dateEcheance) {
      yPosition += lineHeight;
      yPosition = addText(`Échéance : ${new Date(recap.dossier.dateEcheance).toLocaleDateString('fr-FR')}`, margin, yPosition);
    }
    yPosition += sectionSpacing;

    // Description (texte libre uniquement)
    if (recap.dossier.description && String(recap.dossier.description).trim()) {
      yPosition = addSection('DESCRIPTION', yPosition);
      yPosition = addMultilineText(String(recap.dossier.description), margin, yPosition, { width: doc.page.width - 2 * margin, align: 'justify' });
      yPosition += sectionSpacing;
    }

    // Informations du formulaire (chaque champ a sa rubrique)
    if (Array.isArray(recap.dossier.champsFormulaire) && recap.dossier.champsFormulaire.length > 0) {
      yPosition = addSection('INFORMATIONS DU FORMULAIRE', yPosition);
      recap.dossier.champsFormulaire.forEach((c) => {
        const libelle = (c && (c.libelle || c.nom)) || '';
        const valeur = (c && c.valeur) || '';
        doc.font('Helvetica-Bold');
        yPosition = addText(`${libelle} :`, margin, yPosition, { continued: true, width: doc.page.width - 2 * margin });
        doc.font('Helvetica');
        yPosition = addText(` ${valeur}`, margin, yPosition, { width: doc.page.width - 2 * margin });
        yPosition += lineHeight;
      });
      yPosition += sectionSpacing;
    }

    // Recommandations & décisions (création d'entreprise)
    if (Array.isArray(recap.dossier.recommandations) && recap.dossier.recommandations.length > 0) {
      yPosition = addSection('RECOMMANDATIONS & DÉCISIONS', yPosition);
      const statutLabel = (s) => (s === 'acceptee' ? 'Acceptée' : s === 'refusee' ? 'Refusée' : 'En attente');
      recap.dossier.recommandations.forEach((r, idx) => {
        doc.font('Helvetica-Bold');
        yPosition = addText(`Recommandation ${idx + 1} - ${statutLabel(r.statut)}`, margin, yPosition, { width: doc.page.width - 2 * margin });
        doc.font('Helvetica');
        if (r.formeJuridiqueRecommandee) yPosition = addText(`Forme juridique conseillée : ${r.formeJuridiqueRecommandee}`, margin, yPosition, { width: doc.page.width - 2 * margin });
        if (r.demarcheRecommandee) yPosition = addMultilineText(`Démarche : ${r.demarcheRecommandee}`, margin, yPosition, { width: doc.page.width - 2 * margin });
        if (r.motif) yPosition = addMultilineText(`Motif : ${r.motif}`, margin, yPosition, { width: doc.page.width - 2 * margin });
        if (r.statut === 'refusee' && r.motifRefus) yPosition = addMultilineText(`Motif du refus : ${r.motifRefus}`, margin, yPosition, { width: doc.page.width - 2 * margin });
        if (r.decidedAt) yPosition = addText(`Décision le : ${new Date(r.decidedAt).toLocaleDateString('fr-FR')}`, margin, yPosition, { width: doc.page.width - 2 * margin });
        yPosition += lineHeight;
      });
      yPosition += sectionSpacing;
    }

    // Informations client
    yPosition = addSection('INFORMATIONS CLIENT', yPosition);
    yPosition = addText(`Nom : ${recap.client.nom || 'N/A'}`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Email : ${recap.client.email || 'N/A'}`, margin, yPosition);
    yPosition += lineHeight;
    if (recap.client.telephone) {
      yPosition = addText(`Téléphone : ${recap.client.telephone}`, margin, yPosition);
      yPosition += lineHeight;
    }
    if (recap.client.inscritDepuis) {
      yPosition = addText(`Inscrit depuis : ${new Date(recap.client.inscritDepuis).toLocaleDateString('fr-FR')}`, margin, yPosition);
      yPosition += lineHeight;
    }
    yPosition += sectionSpacing;
    
    // Équipe
    yPosition = addSection('ÉQUIPE DE TRAITEMENT', yPosition);
    if (recap.equipe.createur) {
      yPosition = addText(`Créateur : ${recap.equipe.createur.nom} (${recap.equipe.createur.email})`, margin, yPosition);
      yPosition += lineHeight;
    }
    if (recap.equipe.chefEquipe) {
      yPosition = addText(`Chef d'équipe : ${recap.equipe.chefEquipe.nom} (${recap.equipe.chefEquipe.email})`, margin, yPosition);
      yPosition += lineHeight;
    }
    if (recap.equipe.membres && recap.equipe.membres.length > 0) {
      yPosition = addText(`Membres de l'équipe : ${recap.equipe.membres.map(m => m.nom).join(', ')}`, margin, yPosition);
      yPosition += lineHeight;
    }
    yPosition += sectionSpacing;
    
    // Explication du dossier (compléments au récit, visibles par tous) - placés AVANT les documents
    if (recap.complementsRecit && recap.complementsRecit.length > 0) {
      yPosition = addSection('EXPLICATION DU DOSSIER', yPosition);
      doc.fontSize(10);
      recap.complementsRecit.forEach((c, index) => {
        const dateStr = c.addedAt ? new Date(c.addedAt).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
        const authorLabel = [c.authorName, c.role].filter(Boolean).join(' • ');
        const titlePart = c.title && String(c.title).trim() ? ` - ${String(c.title).trim()}` : '';
        yPosition = addText(`${index + 1}. Le ${dateStr} - ${authorLabel}${titlePart}`, margin, yPosition);
        yPosition += lineHeight * 0.5;
        yPosition = addMultilineText(c.text, margin + 10, yPosition, {
          width: doc.page.width - 2 * margin - 10,
          align: 'left'
        });
        yPosition += lineHeight;
      });
      yPosition += sectionSpacing;
    }
    
    // Documents
    yPosition = addSection('DOCUMENTS', yPosition);
    yPosition = addText(`Total : ${recap.documents.total} document(s)`, margin, yPosition);
    yPosition += lineHeight;
    if (recap.documents.liste && recap.documents.liste.length > 0) {
      recap.documents.liste.forEach((doc, index) => {
        yPosition = addText(`${index + 1}. ${doc.nom}`, margin + 20, yPosition);
        yPosition += lineHeight * 0.7;
        yPosition = addText(`   Type: ${doc.type} | Taille: ${doc.taille ? (doc.taille / 1024).toFixed(2) + ' KB' : 'N/A'} | Ajouté par: ${doc.uploadPar} | Date: ${new Date(doc.dateUpload).toLocaleDateString('fr-FR')}`, margin + 20, yPosition);
        yPosition += lineHeight;
      });
    }
    yPosition += sectionSpacing;
    
    // Demandes de documents
    if (recap.documentRequests.total > 0) {
      yPosition = addSection('DEMANDES DE DOCUMENTS', yPosition);
      yPosition = addText(`Total : ${recap.documentRequests.total} demande(s)`, margin, yPosition);
      yPosition += lineHeight;
      yPosition = addText(`En attente : ${recap.documentRequests.enAttente} | Reçus : ${recap.documentRequests.recus}`, margin, yPosition);
      yPosition += sectionSpacing;
    }
    // Tâches
    if (recap.taches.total > 0) {
      yPosition = addSection('TÂCHES', yPosition);
      yPosition = addText(`Total : ${recap.taches.total} tâche(s)`, margin, yPosition);
      yPosition += lineHeight;
      yPosition = addText(`En cours : ${recap.taches.enCours} | Terminées : ${recap.taches.terminees}`, margin, yPosition);
      yPosition += lineHeight;
      if (recap.taches.liste && recap.taches.liste.length > 0) {
        recap.taches.liste.slice(0, 10).forEach((task, index) => {
          yPosition = addText(`${index + 1}. ${task.titre}`, margin + 20, yPosition);
          yPosition += lineHeight * 0.7;
          yPosition = addText(`   Statut: ${task.statut} | Priorité: ${task.priorite} | Assigné à: ${task.assigneA}`, margin + 20, yPosition);
          yPosition += lineHeight;
        });
      }
      yPosition += sectionSpacing;
    }
    
    // Messages
    if (recap.messages.total > 0) {
      yPosition = addSection('COMMUNICATION', yPosition);
      yPosition = addText(`Total : ${recap.messages.total} message(s) échangé(s)`, margin, yPosition);
      yPosition += sectionSpacing;
    }
    
    // Rendez-vous
    if (recap.rendezVous.total > 0) {
      yPosition = addSection('RENDEZ-VOUS', yPosition);
      yPosition = addText(`Total : ${recap.rendezVous.total} rendez-vous`, margin, yPosition);
      yPosition += lineHeight;
      yPosition = addText(`Passés : ${recap.rendezVous.passes} | À venir : ${recap.rendezVous.aVenir}`, margin, yPosition);
      yPosition += sectionSpacing;
    }
    
    // Transmissions
    if (recap.transmissions && recap.transmissions.length > 0) {
      yPosition = addSection('TRANSMISSIONS AUX PARTENAIRES', yPosition);
      recap.transmissions.forEach((trans, index) => {
        if (trans.partenaire) {
          yPosition = addText(`${index + 1}. ${trans.partenaire.nom}`, margin + 20, yPosition);
          yPosition += lineHeight * 0.7;
          yPosition = addText(`   Transmis le: ${new Date(trans.dateTransmission).toLocaleDateString('fr-FR')} | Statut: ${trans.statut}`, margin + 20, yPosition);
          if (trans.accepte && trans.dateAcceptation) {
            yPosition += lineHeight * 0.7;
            yPosition = addText(`   Accepté le: ${new Date(trans.dateAcceptation).toLocaleDateString('fr-FR')}`, margin + 20, yPosition);
          }
          yPosition += lineHeight;
        }
      });
      yPosition += sectionSpacing;
    }
    
    // Statistiques
    yPosition = addSection('STATISTIQUES', yPosition);
    yPosition = addText(`Durée de traitement : ${recap.statistiques.dureeTraitement} jour(s)`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Nombre de modifications : ${recap.statistiques.nombreModifications}`, margin, yPosition);
    yPosition += lineHeight;
    yPosition = addText(`Changements de statut : ${recap.statistiques.nombreChangementsStatut}`, margin, yPosition);
    yPosition += sectionSpacing;
    
    // Description
    if (recap.dossier.description) {
      yPosition = addSection('DESCRIPTION', yPosition);
      doc.fontSize(10);
      yPosition = addMultilineText(recap.dossier.description, margin, yPosition, {
        width: doc.page.width - 2 * margin,
        align: 'left'
      });
      yPosition += sectionSpacing;
    }
    
    // Notes
    if (recap.dossier.notes) {
      yPosition = addSection('NOTES INTERNES', yPosition);
      doc.fontSize(10);
      yPosition = addMultilineText(recap.dossier.notes, margin, yPosition, {
        width: doc.page.width - 2 * margin,
        align: 'left'
      });
      yPosition += sectionSpacing;
    }
    
    // Gérer les erreurs du stream PDF
    doc.on('error', (err) => {
      console.error('Erreur dans le stream PDF:', err);
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          message: 'Erreur lors de la génération du PDF',
          error: err.message
        });
      }
    });
    
    // Ajouter le footer sur toutes les pages AVANT de finaliser
    try {
      const bufferedPages = doc.bufferedPageRange();
      if (bufferedPages && bufferedPages.count > 0) {
        const totalPages = bufferedPages.count;
        const startPage = bufferedPages.start;
        
        for (let i = startPage; i < startPage + totalPages; i++) {
          doc.switchToPage(i);
          doc.fontSize(8).fillColor('#666666');
          const footerText = `${PLATFORM_CONFIG.name} - ${PLATFORM_CONFIG.website} - ${PLATFORM_CONFIG.email} | Page ${i - startPage + 1}/${totalPages}`;
          doc.text(
            footerText,
            margin,
            doc.page.height - 30,
            { align: 'center', width: doc.page.width - 2 * margin }
          );
        }
      }
    } catch (err) {
      console.warn('⚠️ Erreur lors de l\'ajout du footer:', err.message);
      // Continuer même si l'ajout du footer échoue
    }
    
    // Finaliser le PDF
    doc.end();
    
  } catch (error) {
    console.error('Erreur lors de la génération du PDF:', error);
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: 'Erreur lors de la génération du PDF',
        error: error.message
      });
    }
  }
});

// @route   POST /api/user/dossiers/:id/tarification-payment-reminder
// @desc    Relance client : notification in-app + SMS court (1 segment) si numéro présent
// @access  Private (admin, superadmin)
router.post(
  '/:id/tarification-payment-reminder',
  protect,
  authorize('admin', 'superadmin'),
  async (req, res) => {
    try {
      const dossierId = req.params.id;
      if (!mongoose.Types.ObjectId.isValid(dossierId)) {
        return res.status(400).json({ success: false, message: 'Identifiant de dossier invalide' });
      }

      const dossier = await Dossier.findById(dossierId).lean();
      if (!dossier) {
        return res.status(404).json({ success: false, message: 'Dossier non trouvé' });
      }

      if (dossier.fraisExoneres) {
        return res.status(400).json({
          success: false,
          message: 'Dossier exonéré : relance paiement non applicable.'
        });
      }

      const hasPaymentDefined =
        normalizeMontantTarificationFixe(dossier.montantTarificationFixe) > 0 || !!dossier.formuleTarifaire;
      if (!hasPaymentDefined) {
        return res.status(400).json({
          success: false,
          message: 'Aucun montant ni formule de tarification définie pour ce dossier.'
        });
      }

      if (dossier.paiementTarificationEffectue) {
        return res.status(400).json({
          success: false,
          message: 'Le paiement est déjà enregistré comme effectué.'
        });
      }

      const lastReminderNotif = await Notification.findOne({
        type: 'tarification_payment_reminder',
        'metadata.dossierId': dossierId.toString(),
      })
        .sort({ createdAt: -1 })
        .select('createdAt');
      if (lastReminderNotif?.createdAt) {
        const elapsed = Date.now() - new Date(lastReminderNotif.createdAt).getTime();
        if (elapsed < MIN_REMINDER_INTERVAL_MS) {
          const remainingMs = MIN_REMINDER_INTERVAL_MS - elapsed;
          const remainingHours = Math.ceil(remainingMs / (60 * 60 * 1000));
          const nextReminderAt = new Date(new Date(lastReminderNotif.createdAt).getTime() + MIN_REMINDER_INTERVAL_MS);
          return res.status(429).json({
            success: false,
            message: `Relance déjà envoyée récemment. Prochaine relance possible dans environ ${remainingHours}h.`,
            reminderCooldownHours: 48,
            nextReminderAt,
          });
        }
      }

      let clientUserId = null;
      if (dossier.user) {
        clientUserId = dossier.user.toString();
      } else if (dossier.clientEmail) {
        const userByEmail = await User.findOne({
          email: String(dossier.clientEmail).toLowerCase()
        }).select('_id');
        if (userByEmail) clientUserId = userByEmail._id.toString();
      }

      if (!clientUserId) {
        return res.status(400).json({
          success: false,
          message: 'Client introuvable : associez un compte ou un email client au dossier.'
        });
      }

      const dossierTitle = dossier.titre || dossier.numero || 'votre dossier';
      const refCourte = (dossier.numero || dossierId.slice(-8)).toString().replace(/\s+/g, '').slice(0, 20);
      const montantFixe = normalizeMontantTarificationFixe(dossier.montantTarificationFixe);
      const messageInApp =
        montantFixe > 0
          ? `Le règlement de la tarification (${montantFixe.toLocaleString('fr-FR', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2
            })} ${dossier.tarificationDevise || 'EUR'}) pour le dossier « ${dossierTitle} » est en attente. Finalisez depuis la rubrique Tarification.`
          : `Le dossier « ${dossierTitle} » : choix de formule et paiement tarifaire sont attendus. Consultez Tarification dans votre espace client.`;

      const notif = await createNotification(
        clientUserId,
        'tarification_payment_reminder',
        'Rappel : paiement tarification en attente',
        messageInApp,
        '/client/tarification',
        {
          dossierId: dossierId.toString(),
          sentByAdmin: req.user.id?.toString?.() || String(req.user.id),
          reminderCooldownHours: 48,
        }
      );

      if (!notif) {
        return res.status(500).json({
          success: false,
          message: 'Impossible de créer la notification in-app (voir les logs serveur).'
        });
      }

      let emailSent = false;
      let emailSkipped = null;

      const mailUser = await User.findById(clientUserId).select('email firstName phone');
      if (dossier.isStandby) {
        emailSkipped = 'dossier_standby';
      } else if (!mailUser?.email || !String(mailUser.email).trim()) {
        emailSkipped = 'no_email';
      } else {
        try {
          emailSent = await sendTransactionalEmail({
            to: mailUser.email,
            toName: mailUser.firstName || '',
            subject: 'Rappel : tarification - Ada Papers',
            htmlContent: `<p>Bonjour,</p><p>${escapeHtml(messageInApp)}</p><p>Nous vous invitons à reguleriser la situation depuis votre espace client, rubrique Tarification.</p><p>En cas de difficulte, notre equipe reste a votre disposition.</p>`,
            textContent: `${messageInApp}

Nous vous invitons a regulariser la situation depuis votre espace client, rubrique Tarification.
En cas de difficulte, notre equipe reste a votre disposition.`,
          });
          if (!emailSent) emailSkipped = 'brevo_error';
        } catch (mailErr) {
          console.error('Avertissement email relance tarification:', mailErr);
          emailSkipped = mailErr.message || 'email_error';
        }
      }

      let smsSent = false;
      let smsSkipped = null;

      const clientPhone = mailUser?.phone || dossier.clientTelephone || dossier.telephone || null;
      if (!clientPhone || !String(clientPhone).trim()) {
        smsSkipped = 'no_phone';
      } else {
        try {
          const smsResult = await sendNotificationSMS(
            String(clientPhone).trim(),
            'tarification_payment_reminder',
            { dossierId: dossierId.toString() },
            {
              userId: clientUserId,
              sentBy: req.user.id?.toString?.() || String(req.user.id),
              context: 'tarification_reminder',
              contextId: dossierId.toString(),
              skipPreferences: false,
              preferPush: false,
            }
          );
          if (smsResult?.skipped) {
            smsSkipped = smsResult.reason || 'skipped';
          } else {
            smsSent = true;
          }
        } catch (smsErr) {
          console.error('Avertissement SMS relance tarification:', smsErr);
          smsSkipped = smsErr.message || 'sms_error';
        }
      }

      const parts = ['notification in-app'];
      if (emailSent) parts.push('email');
      if (smsSent) parts.push('SMS');
      const hint = [
        !emailSent && emailSkipped ? `email non envoye (${emailSkipped})` : null,
        !smsSent && smsSkipped ? `SMS non envoye (${smsSkipped})` : null,
      ].filter(Boolean).join(', ');

      return res.json({
        success: true,
        message: `Relance enregistree (${parts.join(' + ')})${hint ? ` - ${hint}` : ''}.`,
        notificationCreated: true,
        emailSent,
        emailSkipped: emailSent ? null : emailSkipped,
        smsSent,
        smsSkipped: smsSent ? null : smsSkipped,
      });
    } catch (error) {
      console.error('Erreur relance tarification:', error);
      return res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }
);

// @route   POST /api/user/dossiers/:id/tarification-prestations/:prestationId/mark-paid
// @desc    Marquer une prestation de tarification comme réglée (admin / superadmin)
// @access  Private (admin, superadmin)
router.post(
  '/:id/tarification-prestations/:prestationId/mark-paid',
  protect,
  authorize('admin', 'superadmin'),
  async (req, res) => {
    try {
      const dossierId = req.params.id;
      const prestationId = String(req.params.prestationId || '').trim();
      if (!mongoose.Types.ObjectId.isValid(dossierId) || !mongoose.Types.ObjectId.isValid(prestationId)) {
        return res.status(400).json({ success: false, message: 'Identifiant invalide.' });
      }

      const dossier = await Dossier.findById(dossierId);
      if (!dossier) {
        return res.status(404).json({ success: false, message: 'Dossier non trouvé.' });
      }
      if (dossier.fraisExoneres) {
        return res.status(400).json({ success: false, message: 'Dossier exonéré : prestation non applicable.' });
      }

      const prestations = Array.isArray(dossier.tarificationPrestations) ? dossier.tarificationPrestations : [];
      const prestation = prestations.find((p) => String(p?._id || '') === prestationId);
      if (!prestation) {
        return res.status(404).json({ success: false, message: 'Prestation introuvable.' });
      }
      if (String(prestation.statut || 'a_regler') === 'reglee') {
        return res.status(400).json({ success: false, message: 'Cette prestation est déjà marquée comme réglée.' });
      }

      prestation.statut = 'reglee';
      prestation.regleeAt = new Date();
      prestation.regleeBy = req.user.id;

      const remaining = prestations.filter((p) => String(p?.statut || 'a_regler') !== 'reglee');
      if (remaining.length === 0) {
        dossier.paiementTarificationEffectue = true;
        dossier.paiementTarificationEffectueAt = new Date();
        dossier.paiementTarificationEffectueBy = req.user.id;
      }

      await dossier.save();

      let clientUserId = null;
      if (dossier.user) {
        clientUserId = dossier.user.toString();
      } else if (dossier.clientEmail) {
        const userByEmail = await User.findOne({
          email: String(dossier.clientEmail).toLowerCase(),
        }).select('_id');
        if (userByEmail) clientUserId = userByEmail._id.toString();
      }

      const dossierTitle = dossier.titre || dossier.numero || 'votre dossier';
      const label = String(prestation.label || 'Prestation').trim();
      const montant = Number(prestation.montant || 0);
      const amountText = Number.isFinite(montant)
        ? montant.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : '0,00';

      if (clientUserId) {
        const remainingCount = remaining.length;
        const message =
          remainingCount > 0
            ? `Ada Papers a enregistré le règlement de la prestation « ${label} » (${amountText} ${dossier.tarificationDevise || 'EUR'}) pour le dossier « ${dossierTitle} ». Il reste ${remainingCount} prestation${remainingCount > 1 ? 's' : ''} à régler.`
            : `Ada Papers a enregistré le règlement de la prestation « ${label} » (${amountText} ${dossier.tarificationDevise || 'EUR'}) pour le dossier « ${dossierTitle} ». Toutes les prestations de tarification sont désormais réglées.`;

        await createNotification(
          clientUserId,
          'tarification_prestation_paid',
          remainingCount > 0 ? 'Paiement de prestation enregistré' : 'Tarification réglée',
          message,
          '/client/tarification',
          {
            dossierId: dossier._id.toString(),
            prestationId,
            prestationLabel: label,
            remainingCount,
          }
        );
      }

      const dossierPopulated = await Dossier.findById(dossier._id)
        .populate('user', 'firstName lastName email phone profilePhoto')
        .populate('createdBy', 'firstName lastName email');

      return res.json({
        success: true,
        message: 'Prestation marquée comme réglée.',
        dossier: dossierPopulated,
      });
    } catch (error) {
      console.error('Erreur marquage prestation tarification:', error);
      return res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined,
      });
    }
  }
);

// @route   POST /api/user/dossiers/:id/tarification-echeances/:echeanceId/mark-paid
// @desc    Marquer une échéance de tarification comme réglée (admin / superadmin)
// @access  Private (admin, superadmin)
router.post(
  '/:id/tarification-echeances/:echeanceId/mark-paid',
  protect,
  authorize('admin', 'superadmin'),
  async (req, res) => {
    try {
      const dossierId = req.params.id;
      const echeanceId = String(req.params.echeanceId || '').trim();
      if (!mongoose.Types.ObjectId.isValid(dossierId) || !mongoose.Types.ObjectId.isValid(echeanceId)) {
        return res.status(400).json({ success: false, message: 'Identifiant invalide.' });
      }

      const dossier = await Dossier.findById(dossierId);
      if (!dossier) {
        return res.status(404).json({ success: false, message: 'Dossier non trouvé.' });
      }
      if (dossier.fraisExoneres) {
        return res.status(400).json({ success: false, message: 'Dossier exonéré : échéance non applicable.' });
      }

      const echeances = Array.isArray(dossier.tarificationEcheances) ? dossier.tarificationEcheances : [];
      const echeance = echeances.find((row) => String(row?._id || '') === echeanceId);
      if (!echeance) {
        return res.status(404).json({ success: false, message: 'Échéance introuvable.' });
      }
      if (String(echeance.statut || 'a_regler') === 'reglee') {
        return res.status(400).json({ success: false, message: 'Cette échéance est déjà marquée comme réglée.' });
      }

      echeance.statut = 'reglee';
      echeance.regleeAt = new Date();
      echeance.regleeBy = req.user.id;

      const remaining = echeances.filter((row) => String(row?.statut || 'a_regler') !== 'reglee');
      if (remaining.length === 0) {
        dossier.paiementTarificationEffectue = true;
        dossier.paiementTarificationEffectueAt = new Date();
        dossier.paiementTarificationEffectueBy = req.user.id;
      }

      await dossier.save();

      const dossierPopulated = await Dossier.findById(dossier._id)
        .populate('user', 'firstName lastName email phone profilePhoto')
        .populate('createdBy', 'firstName lastName email');

      return res.json({
        success: true,
        message: 'Échéance marquée comme réglée.',
        dossier: dossierPopulated,
      });
    } catch (error) {
      console.error('Erreur marquage échéance tarification:', error);
      return res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined,
      });
    }
  }
);

// @route   POST /api/user/dossiers/tarification-notify-user
// @desc    Envoi d'une demande de tarification à un utilisateur, même sans dossier (in-app + push + email + SMS +33)
// @access  Private (admin, superadmin)
router.post(
  '/tarification-notify-user',
  protect,
  authorize('admin', 'superadmin'),
  [
    body('userId').isMongoId().withMessage('Utilisateur invalide'),
    body('motif')
      .trim()
      .isLength({ min: 3, max: 1000 })
      .withMessage('Le motif est requis (3 à 1000 caractères)'),
    body('amount')
      .optional({ nullable: true })
      .custom((value) => {
        if (value === '' || value == null) return true;
        const n = Number(typeof value === 'string' ? value.replace(',', '.').trim() : value);
        return Number.isFinite(n) && n >= 0;
      })
      .withMessage('Le montant est invalide'),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          message: 'Erreurs de validation',
          errors: errors.array(),
        });
      }

      const userId = String(req.body.userId);
      const motif = String(req.body.motif || '').trim().slice(0, 1000);
      const amountRaw = req.body.amount;
      const amount =
        amountRaw === '' || amountRaw == null
          ? null
          : Number(typeof amountRaw === 'string' ? amountRaw.replace(',', '.').trim() : amountRaw);

      const user = await User.findById(userId).select('firstName lastName email phone whatsappPhone role');
      if (!user) {
        return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
      }

      const existingPending = await StandaloneTarificationRequest.findOne({
        user: user._id,
        status: 'pending',
      })
        .sort({ createdAt: -1 })
        .select('_id createdAt amount motif');
      if (existingPending) {
        return res.status(409).json({
          success: false,
          code: 'standalone_pending_exists',
          message: 'Une demande sans dossier est déjà en attente pour cet utilisateur.',
          existingRequest: {
            id: existingPending._id,
            createdAt: existingPending.createdAt,
            amount: existingPending.amount ?? null,
            motif: existingPending.motif,
          },
        });
      }

      const userDisplay =
        `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.email || user.phone || 'Utilisateur';
      const amountSentence =
        amount != null && Number.isFinite(amount) && amount > 0
          ? `Montant à régler : ${amount.toLocaleString('fr-FR', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })} EUR.\n\n`
          : '';

      const requestDoc = await StandaloneTarificationRequest.create({
        user: user._id,
        adminSender: req.user.id,
        motif,
        ...(amount != null && Number.isFinite(amount) ? { amount } : {}),
      });

      const title = 'Paiement requis';
      const message = `${amountSentence}Motif : ${motif}`;
      const lien = getTarificationLinkByRole(user.role);

      const notif = await createNotification(
        user._id.toString(),
        'tarification_choice_requested',
        title,
        message,
        lien,
        {
          sentByAdmin: req.user.id?.toString?.() || String(req.user.id),
          targetUserId: user._id.toString(),
          requestId: requestDoc._id.toString(),
          motif: motif.slice(0, 200),
          ...(amount != null && Number.isFinite(amount) ? { amount } : {}),
          standalone: true,
        }
      );
      if (!notif) {
        return res.status(500).json({
          success: false,
          message: 'Impossible de créer la notification in-app',
        });
      }

      let emailSent = false;
      let emailSkipped = null;
      if (!user.email || !String(user.email).trim()) {
        emailSkipped = 'no_email';
      } else {
        try {
          emailSent = await sendTransactionalEmail({
            to: user.email,
            toName: user.firstName || '',
            subject: `${title} - Ada Papers`,
            htmlContent: `<p>Bonjour ${escapeHtml(user.firstName || userDisplay)},</p><p>${escapeHtml(message).replace(/\n/g, '<br/>')}</p>`,
            textContent: `Bonjour ${user.firstName || userDisplay},\n\n${message}`,
          });
          if (!emailSent) emailSkipped = 'brevo_error';
        } catch (mailErr) {
          console.error('⚠️ Email tarification utilisateur:', mailErr);
          emailSkipped = mailErr?.message || 'email_error';
        }
      }

      let notifChannel = 'none';
      const waPhoneUser = user.whatsappPhone || user.phone;
      const formattedPhoneUser = formatPhoneNumber(waPhoneUser || '');
      if (formattedPhoneUser) {
        try {
          const prenomUser = user.firstName || userDisplay;
          const montantStr = amount != null && Number.isFinite(amount) && amount > 0 ? amount.toFixed(2) : '0';
          notifChannel = await sendNotificationWhatsAppOrSMS({
            waPhone: formattedPhoneUser,
            templateName: 'demande_paiement',
            waParams: [prenomUser, montantStr, motif.slice(0, 100)],
            smsFallback: formattedPhoneUser.startsWith('+33') ? async () => {
              const smsText = `Ada Papers: ${title}. ${amount != null && amount > 0 ? `Montant ${amount.toFixed(2)} EUR. ` : ''}Motif: ${motif}. Consultez votre espace.`;
              await sendSMS(formattedPhoneUser, smsText);
            } : undefined,
          });
        } catch (notifErr) {
          console.error('Notification tarification user - non bloquant:', notifErr?.message);
        }
      }

      return res.json({
        success: true,
        message: `Notification envoyee a ${userDisplay}.`,
        inAppSent: true,
        pushSent: true,
        emailSent,
        emailSkipped: emailSent ? null : emailSkipped,
        notifChannel,
      });
    } catch (error) {
      console.error('Erreur tarification-notify-user:', error);
      return res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined,
      });
    }
  }
);

// @route   POST /api/user/dossiers/tarification-guest-notify
// @desc    Envoyer une demande de paiement par email/SMS a un tiers sans compte Ada Papers
// @access  Private (admin, superadmin)
router.post(
  '/tarification-guest-notify',
  protect,
  authorize('admin', 'superadmin'),
  [
    body('guestNom').notEmpty().trim().withMessage('Le nom du destinataire est requis.'),
    body('guestEmail').isEmail().normalizeEmail({ gmail_dots: false }).withMessage('Email invalide.'),
    body('guestPhone').optional({ nullable: true }).trim(),
    body('motif').notEmpty().trim().withMessage('Le motif est requis.'),
    body('amount')
      .optional({ nullable: true })
      .custom((v) => {
        if (v === '' || v == null) return true;
        const n = Number(typeof v === 'string' ? v.replace(',', '.').trim() : v);
        return Number.isFinite(n) && n >= 0;
      })
      .withMessage('Montant invalide.'),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, message: 'Erreurs de validation', errors: errors.array() });
      }

      const guestNom = String(req.body.guestNom || '').trim().slice(0, 200);
      const guestEmail = String(req.body.guestEmail || '').trim().toLowerCase();
      const guestPhone = String(req.body.guestPhone || '').trim().slice(0, 50) || null;
      const motif = String(req.body.motif || '').trim().slice(0, 1000);
      const amountRaw = req.body.amount;
      const amount =
        amountRaw === '' || amountRaw == null
          ? null
          : Number(typeof amountRaw === 'string' ? amountRaw.replace(',', '.').trim() : amountRaw);

      const amountLine =
        amount != null && Number.isFinite(amount) && amount > 0
          ? `Montant a regler : ${amount.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} EUR`
          : null;

      const requestDoc = await StandaloneTarificationRequest.create({
        isGuest: true,
        guestNom,
        guestEmail,
        guestPhone: guestPhone || undefined,
        adminSender: req.user.id,
        motif,
        ...(amount != null && Number.isFinite(amount) ? { amount } : {}),
        status: 'pending',
      });

      let emailSent = false;
      let emailSkipped = null;
      try {
        const amountHtml = amountLine ? `<p><strong>${escapeHtml(amountLine)}</strong></p>` : '';
        const htmlContent = `
<p>Bonjour ${escapeHtml(guestNom)},</p>
<p>L'equipe Ada Papers vous adresse une demande de reglement.</p>
<p><strong>Motif :</strong> ${escapeHtml(motif)}</p>
${amountHtml}
<p>Vous pouvez regler par l'un des moyens suivants :</p>
<table style="border-collapse:collapse;margin:12px 0">
  <tr><td style="padding:6px 14px 6px 0;font-weight:bold">WERO</td><td style="padding:6px 0;font-family:monospace">+33 7 68 03 33 58</td></tr>
  <tr><td style="padding:6px 14px 6px 0;font-weight:bold">PayPal</td><td style="padding:6px 0">wadepaw@gmail.com</td></tr>
  <tr><td style="padding:6px 14px 6px 0;font-weight:bold">Virement</td><td style="padding:6px 0;font-family:monospace">FR76 3000 4012 1800 0014 7080 247</td></tr>
</table>
<p style="font-size:0.85em;color:#555">Merci d'indiquer <strong>${escapeHtml(motif.slice(0, 50))}</strong> en reference de votre paiement.</p>
<p style="margin-top:16px">Cordialement,<br>L'equipe Ada Papers</p>`;

        const textContent = [
          `Bonjour ${guestNom},`,
          ``,
          `Ada Papers vous adresse une demande de reglement.`,
          `Motif : ${motif}`,
          amountLine || '',
          ``,
          `Coordonnees de paiement :`,
          `  WERO      : +33 7 68 03 33 58`,
          `  PayPal    : wadepaw@gmail.com`,
          `  Virement  : FR76 3000 4012 1800 0014 7080 247`,
          ``,
          `Reference a indiquer : ${motif.slice(0, 50)}`,
          ``,
          `Cordialement,`,
          `L'equipe Ada Papers`,
        ].filter((l) => l !== null).join('\n');

        emailSent = await sendTransactionalEmail({
          to: guestEmail,
          toName: guestNom,
          subject: `Demande de reglement - Ada Papers`,
          htmlContent,
          textContent,
        });
        if (!emailSent) emailSkipped = 'brevo_error';
      } catch (mailErr) {
        console.error('[tarification-guest] Email error:', mailErr);
        emailSkipped = mailErr?.message || 'email_error';
      }

      let guestNotifChannel = 'none';
      const formattedGuestPhone = formatPhoneNumber(guestPhone || '');
      if (formattedGuestPhone) {
        try {
          const montantGuestStr = amount != null && Number.isFinite(amount) && amount > 0 ? amount.toFixed(2) : '0';
          guestNotifChannel = await sendNotificationWhatsAppOrSMS({
            waPhone: formattedGuestPhone,
            templateName: 'paiement_guest',
            waParams: [guestNom, montantGuestStr, motif.slice(0, 100)],
            smsFallback: formattedGuestPhone.startsWith('+33') ? async () => {
              const smsText = `Ada Papers - Paiement requis${amount ? ` ${amount.toFixed(2)}EUR` : ''}. Motif: ${motif.slice(0, 60)}. WERO: +33768033358 / Virement: FR76...247. Ref: ${motif.slice(0, 30)}`;
              await sendSMS(formattedGuestPhone, smsText);
            } : undefined,
          });
        } catch (notifErr) {
          console.error('[tarification-guest] Notification - non bloquant:', notifErr?.message);
        }
      }

      return res.json({
        success: true,
        message: `Demande envoyee a ${guestNom} (${guestEmail}).`,
        requestId: requestDoc._id,
        emailSent,
        emailSkipped: emailSent ? null : emailSkipped,
        notifChannel: guestNotifChannel,
      });
    } catch (error) {
      console.error('[tarification-guest] Erreur:', error);
      return res.status(500).json({ success: false, message: 'Erreur serveur', error: process.env.NODE_ENV === 'development' ? error.message : undefined });
    }
  }
);

// @route   POST /api/user/dossiers/tarification-standalone/:requestId/respond
// @desc    Réponse client à une demande de tarification sans dossier (accept/refuse)
// @access  Private (client propriétaire)
router.post(
  '/tarification-standalone/:requestId/respond',
  protect,
  [body('decision').isIn(['accepted', 'refused']).withMessage('Décision invalide (accepted/refused).')],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          message: 'Erreurs de validation',
          errors: errors.array(),
        });
      }

      const requestId = String(req.params.requestId || '');
      if (!mongoose.Types.ObjectId.isValid(requestId)) {
        return res.status(400).json({ success: false, message: 'Demande invalide.' });
      }

      const decision = String(req.body.decision);
      const requestDoc = await StandaloneTarificationRequest.findById(requestId);
      if (!requestDoc) {
        return res.status(404).json({ success: false, message: 'Demande introuvable.' });
      }

      if (String(requestDoc.user) !== String(req.user.id)) {
        return res.status(403).json({ success: false, message: 'Accès refusé.' });
      }

      if (requestDoc.status !== 'pending') {
        return res.status(400).json({
          success: false,
          message: 'Cette demande a déjà reçu une réponse.',
        });
      }

      requestDoc.status = decision;
      requestDoc.respondedAt = new Date();
      requestDoc.respondedBy = req.user.id;
      await requestDoc.save();
      await Notification.updateMany(
        { user: requestDoc.user, type: 'tarification_choice_requested', 'metadata.requestId': String(requestDoc._id) },
        { $set: { 'metadata.decision': decision, 'metadata.respondedAt': requestDoc.respondedAt } }
      );

      const clientDisplay =
        `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email || 'Le client';
      const amountText =
        requestDoc.amount != null && Number.isFinite(requestDoc.amount)
          ? `${Number(requestDoc.amount).toLocaleString('fr-FR', {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })} EUR`
          : null;

      const adminTitle =
        decision === 'accepted'
          ? 'Tarification sans dossier acceptée'
          : 'Tarification sans dossier refusée';
      const adminMessage =
        `${clientDisplay} a ${decision === 'accepted' ? 'accepté' : 'refusé'} la demande de tarification sans dossier.` +
        (amountText ? ` Montant proposé : ${amountText}.` : '') +
        ` Motif : ${String(requestDoc.motif || '').slice(0, 400)}.`;

      await createNotification(
        String(requestDoc.adminSender),
        'tarification_choice_requested',
        adminTitle,
        adminMessage,
        '/admin/dossiers/tarification',
        {
          standalone: true,
          requestId: String(requestDoc._id),
          decision,
          targetUserId: String(requestDoc.user),
        }
      );

      const adminUser = await User.findById(requestDoc.adminSender).select('email firstName lastName');
      let emailSent = false;
      let emailSkipped = null;
      if (!adminUser?.email || !String(adminUser.email).trim()) {
        emailSkipped = 'no_email';
      } else {
        try {
          emailSent = await sendTransactionalEmail({
            to: adminUser.email,
            toName: `${adminUser.firstName || ''} ${adminUser.lastName || ''}`.trim(),
            subject: `${adminTitle} - Ada Papers`,
            htmlContent: `<p>${escapeHtml(adminMessage)}</p>`,
            textContent: adminMessage,
          });
          if (!emailSent) emailSkipped = 'brevo_error';
        } catch (e) {
          console.error('⚠️ Email notification admin (réponse tarification sans dossier):', e);
          emailSkipped = e?.message || 'email_error';
        }
      }

      return res.json({
        success: true,
        message:
          decision === 'accepted'
            ? 'Votre acceptation a été transmise à Ada Papers.'
            : 'Votre refus a été transmis à Ada Papers.',
        decision,
        adminNotified: true,
        emailSent,
        emailSkipped: emailSent ? null : emailSkipped,
      });
    } catch (error) {
      console.error('Erreur tarification-standalone respond:', error);
      return res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined,
      });
    }
  }
);

// @route   GET /api/user/dossiers/tarification-standalone
// @desc    Liste admin des demandes de tarification sans dossier (avec statut)
// @access  Private (admin, superadmin)
router.get('/tarification-standalone', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(2000, Math.floor(limitRaw)) : 100;

    const requests = await StandaloneTarificationRequest.find({})
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('user', 'firstName lastName email phone role')
      .populate('adminSender', 'firstName lastName email role');

    return res.json({
      success: true,
      requests,
      total: requests.length,
    });
  } catch (error) {
    console.error('Erreur tarification-standalone list:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
});

// @route   POST /api/user/dossiers/:id/tarification/reset
// @desc    Reinitialiser tous les champs tarification d'un dossier
// @access  Private (admin, superadmin)
router.post('/:id/tarification/reset', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const dossierId = String(req.params.id || '');
    if (!mongoose.Types.ObjectId.isValid(dossierId)) {
      return res.status(400).json({ success: false, message: 'Identifiant de dossier invalide.' });
    }
    const dossier = await Dossier.findById(dossierId).populate('user', '_id firstName lastName email');
    if (!dossier) {
      return res.status(404).json({ success: false, message: 'Dossier introuvable.' });
    }

    await Dossier.updateOne(
      { _id: dossier._id },
      {
        $unset: {
          formuleTarifaire: 1,
          formuleTarifaireChoisieAt: 1,
          formuleTarifaireReminderSent: 1,
          montantTarificationFixe: 1,
          montantTarificationFixeAt: 1,
          montantTarificationFixeBy: 1,
          tarificationPrestations: 1,
          tarificationNotificationSentAt: 1,
          tarificationLastNotifySummary: 1,
          paiementTarificationEffectue: 1,
          paiementTarificationEffectueAt: 1,
          paiementTarificationEffectueBy: 1,
          tarificationEcheances: 1,
          tarificationPaiementEnPlusieursFoisAutorise: 1,
        },
      }
    );

    let clientUserId = null;
    if (dossier.user) {
      clientUserId = dossier.user._id ? dossier.user._id.toString() : dossier.user.toString();
    }
    if (clientUserId) {
      try {
        const dTitle = dossier.titre || dossier.numero || 'votre dossier';
        const lien = `/client/dossiers/${dossier._id}`;
        await createNotification(
          clientUserId,
          'tarification_reset',
          'Tarification annulee',
          `La tarification de votre dossier "${dTitle}" a ete annulee par votre conseiller. Vous serez recontacte prochainement.`,
          lien,
          { dossierId: dossier._id.toString() }
        );
      } catch (e) {
        console.warn('Notification reset tarification:', e && e.message ? e.message : e);
      }
    }

    return res.json({ success: true, message: 'Tarification supprimee avec succes.' });
  } catch (error) {
    console.error('Erreur reset tarification:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
});

// @route   POST /api/user/dossiers/:id/tarification/sans-objet
// @desc    Marquer (ou demarquer) la tarification d'un dossier comme sans objet
// @access  Private (admin, superadmin)
router.post('/:id/tarification/sans-objet', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const dossierId = String(req.params.id || '');
    if (!mongoose.Types.ObjectId.isValid(dossierId)) {
      return res.status(400).json({ success: false, message: 'Identifiant de dossier invalide.' });
    }
    const dossier = await Dossier.findById(dossierId).populate('user', '_id firstName lastName email');
    if (!dossier) {
      return res.status(404).json({ success: false, message: 'Dossier introuvable.' });
    }

    const actorId = req.user?._id || req.user?.id || null;
    const nowValue = !dossier.tarificationSansObjet;

    await Dossier.updateOne(
      { _id: dossier._id },
      nowValue
        ? { $set: { tarificationSansObjet: true, tarificationSansObjetAt: new Date(), tarificationSansObjetBy: actorId } }
        : { $set: { tarificationSansObjet: false }, $unset: { tarificationSansObjetAt: 1, tarificationSansObjetBy: 1 } }
    );

    const label = dossier.titre || dossier.numero || 'le dossier';
    return res.json({
      success: true,
      sansObjet: nowValue,
      message: nowValue
        ? `Tarification de "${label}" marquee sans objet.`
        : `Tarification de "${label}" retablie.`,
    });
  } catch (error) {
    console.error('Erreur tarification sans-objet:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
});

// @route   POST /api/user/dossiers/tarification-standalone/:requestId/remind
// @desc    Relance d'une demande standalone (in-app + push + email, cooldown 48h)
// @access  Private (admin, superadmin)
router.post('/tarification-standalone/:requestId/remind', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const requestId = String(req.params.requestId || '');
    if (!mongoose.Types.ObjectId.isValid(requestId)) {
      return res.status(400).json({ success: false, message: 'Demande invalide.' });
    }

    const requestDoc = await StandaloneTarificationRequest.findById(requestId)
      .populate('user', 'firstName lastName email role')
      .populate('adminSender', 'firstName lastName email');
    if (!requestDoc) {
      return res.status(404).json({ success: false, message: 'Demande introuvable.' });
    }
    if (requestDoc.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'Seules les demandes en attente peuvent être relancées.',
      });
    }

    const anchor = requestDoc.lastReminderAt || requestDoc.createdAt;
    if (anchor) {
      const elapsed = Date.now() - new Date(anchor).getTime();
      if (elapsed < MIN_REMINDER_INTERVAL_MS) {
        const remainingMs = MIN_REMINDER_INTERVAL_MS - elapsed;
        const remainingHours = Math.ceil(remainingMs / (60 * 60 * 1000));
        return res.status(429).json({
          success: false,
          message: `Relance déjà envoyée récemment. Prochaine relance possible dans environ ${remainingHours}h.`,
          reminderCooldownHours: 48,
          nextReminderAt: new Date(new Date(anchor).getTime() + MIN_REMINDER_INTERVAL_MS),
        });
      }
    }

    const user = requestDoc.user;
    const userDisplay =
      `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || 'Client';
    const amountSentence =
      requestDoc.amount != null && Number.isFinite(Number(requestDoc.amount)) && Number(requestDoc.amount) > 0
        ? `Montant à régler : ${Number(requestDoc.amount).toLocaleString('fr-FR', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })} EUR.\n\n`
        : '';
    const message = `${amountSentence}Rappel : votre paiement est attendu.\n\nMotif : ${String(
      requestDoc.motif || ''
    ).slice(0, 1000)}`;

    const notif = await createNotification(
      String(requestDoc.user?._id || requestDoc.user),
      'tarification_choice_requested',
      'Rappel : paiement requis',
      message,
      getTarificationLinkByRole(user?.role),
      {
        standalone: true,
        requestId: String(requestDoc._id),
        sentByAdmin: req.user.id?.toString?.() || String(req.user.id),
        reminder: true,
        reminderCooldownHours: 48,
      }
    );
    if (!notif) {
      return res.status(500).json({ success: false, message: 'Impossible de créer la notification in-app.' });
    }

    let emailSent = false;
    let emailSkipped = null;
    if (!user?.email || !String(user.email).trim()) {
      emailSkipped = 'no_email';
    } else {
      try {
        emailSent = await sendTransactionalEmail({
          to: user.email,
          toName: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
          subject: 'Rappel : paiement requis - Ada Papers',
          htmlContent: `<p>Bonjour ${escapeHtml(userDisplay)},</p><p>${escapeHtml(message).replace(/\n/g, '<br/>')}</p>`,
          textContent: `Bonjour ${userDisplay},\n\n${message}`,
        });
        if (!emailSent) emailSkipped = 'brevo_error';
      } catch (e) {
        console.error('⚠️ Email relance standalone:', e);
        emailSkipped = e?.message || 'email_error';
      }
    }

    requestDoc.lastReminderAt = new Date();
    requestDoc.reminderCount = Number(requestDoc.reminderCount || 0) + 1;
    await requestDoc.save();

    return res.json({
      success: true,
      message: `Relance envoyée à ${userDisplay}.`,
      inAppSent: true,
      pushSent: true,
      emailSent,
      emailSkipped: emailSent ? null : emailSkipped,
      reminderCooldownHours: 48,
      reminderCount: requestDoc.reminderCount,
      nextReminderAt: new Date(requestDoc.lastReminderAt.getTime() + MIN_REMINDER_INTERVAL_MS),
    });
  } catch (error) {
    console.error('Erreur tarification-standalone remind:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
});

// @route   POST /api/user/dossiers/tarification-standalone/:requestId/cancel
// @desc    Annuler une demande standalone en attente
// @access  Private (admin, superadmin)
router.post('/tarification-standalone/:requestId/cancel', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const requestId = String(req.params.requestId || '');
    if (!mongoose.Types.ObjectId.isValid(requestId)) {
      return res.status(400).json({ success: false, message: 'Demande invalide.' });
    }

    const requestDoc = await StandaloneTarificationRequest.findById(requestId).populate(
      'user',
      'firstName lastName email role'
    );
    if (!requestDoc) {
      return res.status(404).json({ success: false, message: 'Demande introuvable.' });
    }

    if (requestDoc.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'Seules les demandes en attente peuvent être annulées.',
      });
    }

    requestDoc.status = 'cancelled';
    requestDoc.cancelledAt = new Date();
    requestDoc.cancelledBy = req.user.id;
    await requestDoc.save();

    await Notification.updateMany(
      {
        user: requestDoc.user?._id || requestDoc.user,
        type: 'tarification_choice_requested',
        'metadata.requestId': String(requestDoc._id),
      },
      {
        $set: {
          'metadata.decision': 'cancelled',
          'metadata.cancelledAt': requestDoc.cancelledAt,
          'metadata.cancelledBy': String(req.user.id),
        },
      }
    );

    const user = requestDoc.user;
    const userDisplay =
      `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || user?.email || 'client';
    await createNotification(
      String(user?._id || requestDoc.user),
      'tarification_choice_requested',
      'Demande de paiement annulée',
      `La demande de paiement sans dossier a été annulée par Ada Papers. Motif initial: ${String(
        requestDoc.motif || ''
      ).slice(0, 300)}.`,
      getTarificationLinkByRole(user?.role),
      {
        standalone: true,
        requestId: String(requestDoc._id),
        decision: 'cancelled',
      }
    );

    return res.json({
      success: true,
      message: `Demande annulée pour ${userDisplay}.`,
      status: requestDoc.status,
      cancelledAt: requestDoc.cancelledAt,
    });
  } catch (error) {
    console.error('Erreur tarification-standalone cancel:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
});

// @route   PATCH /api/user/dossiers/:id/formule-tarifaire
// @desc    Client (ou équipe Ada Papers) enregistre la formule Standard / Premium
// @access  Private - client propriétaire / email dossier, ou admin / superadmin
router.patch(
  '/:id/formule-tarifaire',
  [body('formule').isIn(['standard', 'premium']).withMessage('Formule invalide (standard ou premium).')],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({
          success: false,
          message: 'Validation',
          errors: errors.array(),
        });
      }

      const dossierId = req.params.id;
      const { formule } = req.body;

      if (!mongoose.Types.ObjectId.isValid(dossierId)) {
        return res.status(400).json({ success: false, message: 'Identifiant de dossier invalide' });
      }

      const dossier = await Dossier.findById(dossierId);
      if (!dossier) {
        return res.status(404).json({ success: false, message: 'Dossier non trouvé' });
      }

      const uid = String(req.user.id);
      const role = req.user.role;
      const userEmail = (req.user.email || '').trim().toLowerCase();

      const ownerId = dossier.user
        ? (dossier.user._id ? dossier.user._id.toString() : dossier.user.toString())
        : null;
      const clientEmailLower = dossier.clientEmail ? String(dossier.clientEmail).trim().toLowerCase() : '';
      const isOwner = ownerId && ownerId === uid;
      const isEmailClient = Boolean(clientEmailLower && userEmail && userEmail === clientEmailLower);
      const isStaff = role === 'admin' || role === 'superadmin';

      if (isStaff) {
        // ok
      } else if (role === 'client' && (isOwner || isEmailClient)) {
        // ok
      } else {
        return res.status(403).json({
          success: false,
          message: 'Accès non autorisé pour enregistrer la formule sur ce dossier.',
        });
      }

      if (dossier.fraisExoneres) {
        return res.status(400).json({
          success: false,
          message: 'Les frais de ce dossier ont été exonérés : aucun choix de formule n’est requis.',
        });
      }
      if (normalizeMontantTarificationFixe(dossier.montantTarificationFixe) > 0) {
        return res.status(400).json({
          success: false,
          message:
            'Un montant de tarification a été fixé : le choix de formule en ligne n’est pas disponible pour ce dossier.',
        });
      }
      if (dossier.paiementTarificationEffectue) {
        return res.status(400).json({
          success: false,
          message: 'Le paiement tarification est déjà enregistré comme effectué.',
        });
      }

      dossier.formuleTarifaire = formule;
      dossier.formuleTarifaireChoisieAt = new Date();
      dossier.formuleTarifaireReminderSent = true;
      await dossier.save();

      const updated = await Dossier.findById(dossierId)
        .populate('user', 'firstName lastName email phone profilePhoto')
        .populate('createdBy', 'firstName lastName email')
        .populate('assignedTo', 'firstName lastName email role');

      return res.json({
        success: true,
        message: 'Formule de tarification enregistrée.',
        dossier: updated,
      });
    } catch (error) {
      console.error('Erreur PATCH formule-tarifaire:', error);
      return res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined,
      });
    }
  }
);

// @route   GET /api/user/dossiers/:id
// @desc    Récupérer un dossier par ID
// @access  Private
router.get('/:id', async (req, res) => {
  try {
    console.log('📥 GET /api/user/dossiers/:id - ID:', req.params.id);
    console.log('📥 User:', req.user?.email || req.user?.id);
    const dossier = await Dossier.findById(req.params.id)
      .populate('user', 'firstName lastName email phone profilePhoto dateNaissance lieuNaissance nationalite sexe numeroEtranger numeroTitre typeTitre dateDelivrance dateExpiration adressePostale ville codePostal pays')
      .populate('createdBy', 'firstName lastName email role')
      .populate('assignedTo', 'firstName lastName email role')
      .populate('teamMembers', 'firstName lastName email role')
      .populate('teamLeader', 'firstName lastName email role')
      .populate('activeCollaborators.user', 'firstName lastName email role')
      .populate('transmittedTo.partenaire', 'firstName lastName email partenaireInfo')
      .populate('transmittedTo.transmittedBy', 'firstName lastName email')
      .populate('documents')
      .populate('messages')
      .populate('rendezVous')
      .populate('createdFromContactMessage');

    if (!dossier) {
      return res.status(404).json({
        success: false,
        message: 'Dossier non trouvé'
      });
    }

    // Vérifier que l'utilisateur a accès à ce dossier
    // L'utilisateur peut accéder si :
    // 1. Il est le propriétaire du dossier (user field)
    // 2. Son email correspond au clientEmail du dossier
    // 3. Il est admin/superadmin
    // 4. Le dossier lui est assigné (assignedTo)
    // 5. Le dossier lui a été transmis (partenaire)
    const isPartenaire = req.user.role === 'partenaire';
    const isTransmittedToPartenaire = dossier.transmittedTo && dossier.transmittedTo.some(
      t => {
        if (!t.partenaire) return false;
        const partenaireId = t.partenaire._id ? t.partenaire._id.toString() : t.partenaire.toString();
        return partenaireId === req.user.id.toString();
      }
    );
    
    // Vérifier chaque condition d'accès
    const isOwner = dossier.user && dossier.user._id && dossier.user._id.toString() === req.user.id.toString();
    const isClientByEmail = dossier.clientEmail && dossier.clientEmail.toLowerCase() === req.user.email.toLowerCase();
    const isSuperAdmin = req.user.role === 'superadmin';
    const canViewAll = await userHasPermission(req.user, 'dossiers', 'consulter');
    const isTeamAssigned = isUserOnDossierTeam(dossier, req.user.id);
    const isAssigned = isTeamAssigned;
    const isTransmitted = isPartenaire && isTransmittedToPartenaire;
    
    let hasAccess = isOwner || isClientByEmail || isSuperAdmin || canViewAll || isTeamAssigned || isTransmitted;

    console.log('🔐 Vérification d\'accès au dossier:', {
      dossierId: req.params.id,
      userId: req.user.id,
      userEmail: req.user.email,
      userRole: req.user.role,
      checks: {
        isOwner,
        isClientByEmail,
        isSuperAdmin,
        canViewAll,
        isAssigned,
        isTransmitted,
        isPartenaire
      },
      dossierUser: dossier.user ? (dossier.user._id ? dossier.user._id.toString() : dossier.user.toString()) : null,
      dossierClientEmail: dossier.clientEmail,
      dossierAssignedTo: dossier.assignedTo ? (dossier.assignedTo._id ? dossier.assignedTo._id.toString() : dossier.assignedTo.toString()) : null,
      transmittedTo: dossier.transmittedTo ? dossier.transmittedTo.map(t => ({
        partenaire: t.partenaire ? (t.partenaire._id ? t.partenaire._id.toString() : t.partenaire.toString()) : null
      })) : []
    });

    if (!hasAccess) {
      console.warn('⚠️ Accès refusé au dossier:', {
        dossierId: req.params.id,
        userId: req.user.id,
        userRole: req.user.role
      });
      return res.status(403).json({
        success: false,
        message: 'Accès non autorisé à ce dossier',
        details: process.env.NODE_ENV === 'development' ? {
          checks: {
            isOwner,
            isClientByEmail,
            isSuperAdmin,
            canViewAll,
            isAssigned,
            isTransmitted
          }
        } : undefined
      });
    }

    const dossierOut = req.user.role === 'partenaire' ? sanitizeDossierForPartenaire(dossier) : dossier;

    res.json({
      success: true,
      dossier: dossierOut
    });
  } catch (error) {
    console.error('Erreur lors de la récupération du dossier:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: error.message
    });
  }
});

// @route   PUT /api/user/dossiers/:id
// @desc    Mettre à jour un dossier
// @access  Private
router.put(
  '/:id',
  [
    // Validation simplifiée : tous les champs sont optionnels
    // Si un champ est fourni, il sera validé, sinon ignoré
    body('categorie').optional().isIn(['sejour_titres', 'contentieux_administratif', 'asile', 'regroupement_familial', 'nationalite_francaise', 'eloignement_urgence', 'constitution_societe', 'autre']).withMessage('Catégorie invalide'),
    body('titre').optional().trim().isLength({ max: 500 }).withMessage('Titre trop long (max 500 caractères)'),
    body('statut').optional().isString().trim().isLength({ max: 200 }).withMessage('Statut invalide'),
    body('priorite').optional().isIn(['basse', 'normale', 'haute', 'urgente']).withMessage('Priorité invalide')
    // Pas de validation pour les autres champs optionnels
  ],
  async (req, res) => {
    try {
      // Log du body reçu pour déboguer
      console.log('📥 PUT /user/dossiers/:id - Body reçu:', JSON.stringify(req.body, null, 2));
      console.log('📥 PUT /user/dossiers/:id - Params:', req.params);
      
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        console.error('❌ Erreurs de validation:', JSON.stringify(errors.array(), null, 2));
        console.error('❌ Body reçu:', JSON.stringify(req.body, null, 2));
        return res.status(400).json({
          success: false,
          message: 'Erreurs de validation',
          errors: errors.array()
        });
      }

      const dossier = await Dossier.findById(req.params.id)
        .populate('user', 'firstName lastName email phone profilePhoto');

      if (!dossier) {
        return res.status(404).json({
          success: false,
          message: 'Dossier non trouvé'
        });
      }

      // Vérifier les permissions
      const dossierUserId = dossier.user ? (dossier.user._id ? dossier.user._id.toString() : dossier.user.toString()) : null;
      let hasModifyPermission = false;
      let scopedModifyOnly = false;
      const isPartenaire = req.user.role === 'partenaire';
      const isSuperAdmin = req.user.role === 'superadmin';
      const canModifyAll = await userHasPermission(req.user, 'dossiers', 'modifier');
      const isTeamAssigned = isUserOnDossierTeam(dossier, req.user.id);
      const isTransmittedToPartenaire = isPartenaire && dossier.transmittedTo && dossier.transmittedTo.some(
        t => {
          if (!t.partenaire) return false;
          const pid = t.partenaire._id ? t.partenaire._id.toString() : t.partenaire.toString();
          return pid === req.user.id.toString();
        }
      );

      // L'utilisateur peut modifier si :
      // 1. Il est le propriétaire du dossier
      // 2. Il est superadmin ou a la permission "dossiers" modifier (accès complet)
      // 3. Il est assigné au dossier (mode restreint : statut, notes, etc.)
      // 4. Il est partenaire et le dossier lui a été transmis et accepté
      if (dossierUserId && dossierUserId === req.user.id.toString()) {
        hasModifyPermission = true;
      } else if (isSuperAdmin || canModifyAll) {
        hasModifyPermission = true;
      } else if (isTeamAssigned) {
        scopedModifyOnly = true;
        hasModifyPermission = true;
      } else if (isTransmittedToPartenaire) {
        hasModifyPermission = true;
      }

      if (!hasModifyPermission) {
        return res.status(403).json({
          success: false,
          message: 'Accès non autorisé à ce dossier'
        });
      }

      if (scopedModifyOnly) {
        const violations = getScopedDossierModifyViolations(req.body);
        if (violations.length > 0) {
          return res.status(403).json({
            success: false,
            message:
              'Accès restreint : vous pouvez uniquement modifier le statut, les notes et le mode veille sur les dossiers qui vous sont assignés.',
            fields: violations,
          });
        }
      }

      // Partenaire : ne peut mettre à jour que les étapes supplémentaires
      if (isPartenaire && hasModifyPermission) {
        const etapesSupplementaires = req.body.etapesSupplementaires;
        if (Array.isArray(etapesSupplementaires)) {
          dossier.etapesSupplementaires = etapesSupplementaires.map((e, idx) => ({
            id: e.id || e.label || `step_${idx}`,
            label: e.label || '',
            dateDebut: e.dateDebut ? new Date(e.dateDebut) : undefined,
            dateFin: e.dateFin ? new Date(e.dateFin) : (e.date ? new Date(e.date) : undefined),
            statut: e.statut || '',
            ordre: typeof e.ordre === 'number' ? e.ordre : idx,
            addedAt: e.addedAt ? new Date(e.addedAt) : new Date(),
            addedBy: req.user.id
          }));
        }
        await dossier.save();
        const updated = await Dossier.findById(dossier._id).populate('user', 'firstName lastName email phone profilePhoto');
        return res.status(200).json({ success: true, message: 'Dossier mis à jour', dossier: updated });
      }

      const {
        titre,
        description,
        categorie,
        type,
        statut,
        priorite,
        dateEcheance,
        notes,
        assignedTo,
        motifRefus,
        notificationMessage,
        etapesSupplementaires: bodyEtapesSupplementaires,
        fraisExoneres,
        fraisExoneresMotif: bodyFraisExoneresMotif,
        montantTarificationFixe,
        tarificationPrestations,
        paiementTarificationEffectue,
        tarificationPaiementEnPlusieursFoisAutorise,
        tarificationEcheances,
        notifyTarificationClient,
        retractTarificationChoiceRequest,
        tarificationClientMessage,
        tarificationDevise,
        isStandby,
        standbyReason,
        standbyUntil,
        isPinned
      } = req.body;

      const shouldNotifyTarificationClientNow =
        notifyTarificationClient === true ||
        notifyTarificationClient === 'true' ||
        notifyTarificationClient === 1 ||
        notifyTarificationClient === '1';
      const shouldRetractTarificationChoiceRequest =
        retractTarificationChoiceRequest === true ||
        retractTarificationChoiceRequest === 'true' ||
        retractTarificationChoiceRequest === 1 ||
        retractTarificationChoiceRequest === '1';

      if (shouldRetractTarificationChoiceRequest && shouldNotifyTarificationClientNow) {
        return res.status(400).json({
          success: false,
          message:
            'Ne combinez pas une rétractation de la demande tarification et un nouvel envoi de notification dans la même requête.',
        });
      }

      const isMontantTarificationPatch =
        montantTarificationFixe !== undefined && montantTarificationFixe !== null;

      const isCabinetTarifRole = req.user.role === 'admin' || req.user.role === 'superadmin';

      /** Équipe Ada Papers : enregistrer uniquement le montant fixe sans aucune notif/SMS « dossier modifié ». */
      const skipMontantSilentNotify =
        (req.body.skipDossierModificationNotify === true || req.body.skipDossierModificationNotify === 'true') &&
        isCabinetTarifRole &&
        (isMontantTarificationPatch || tarificationDevise !== undefined) &&
        !shouldNotifyTarificationClientNow;

      if (
        (montantTarificationFixe !== undefined ||
          tarificationPrestations !== undefined ||
          tarificationEcheances !== undefined ||
          shouldNotifyTarificationClientNow ||
          shouldRetractTarificationChoiceRequest) &&
        !isCabinetTarifRole
      ) {
        return res.status(403).json({
          success: false,
          message:
            'Seuls l’admin ou le superadmin peuvent fixer un montant manuel, envoyer ou rétracter une notification de tarification.',
        });
      }

      const oldStatut = dossier.statut;
      const oldAssignedTo = dossier.assignedTo ? dossier.assignedTo.toString() : null;
      /** Après save : retirer toute trace du montant fixe en base (évite null / 0 résiduel). */
      let shouldUnsetMontantTarificationFixeFields = false;

      const dossierSnapshotBeforeUpdate = {
        titre: (dossier.titre || '').trim(),
        description: dossier.description == null ? '' : String(dossier.description),
        categorie: dossier.categorie || '',
        type: dossier.type == null ? '' : String(dossier.type),
        statut: dossier.statut || '',
        priorite: dossier.priorite || '',
        notes: dossier.notes == null ? '' : String(dossier.notes),
        motifRefus: dossier.motifRefus == null ? '' : String(dossier.motifRefus),
        assignedTo: dossier.assignedTo ? dossier.assignedTo.toString() : null,
        dateEcheanceMs: dossier.dateEcheance ? new Date(dossier.dateEcheance).getTime() : null,
        etapesJson: JSON.stringify(dossier.etapesSupplementaires || []),
        fraisExoneres: !!dossier.fraisExoneres,
        fraisExoneresMotif: dossier.fraisExoneresMotif == null ? '' : String(dossier.fraisExoneresMotif),
        montantTarificationFixe: normalizeMontantTarificationFixe(dossier.montantTarificationFixe),
        tarificationPrestationsJson: JSON.stringify(dossier.tarificationPrestations || []),
        tarificationInstallmentPlanJson: serializeTarificationInstallmentPlan(dossier.tarificationEcheances),
        paiementTarificationEffectue: !!dossier.paiementTarificationEffectue,
        isStandby: !!dossier.isStandby,
        standbyReason: dossier.standbyReason == null ? '' : String(dossier.standbyReason),
        standbyUntilMs: dossier.standbyUntil ? new Date(dossier.standbyUntil).getTime() : null,
        isPinned: !!dossier.isPinned
      };

      // Appliquer directement les modifications
      if (titre !== undefined && titre !== null) {
        dossier.titre = typeof titre === 'string' ? titre.trim() : String(titre).trim();
      }
      if (description !== undefined) dossier.description = description;
      if (categorie) dossier.categorie = categorie;
      if (type !== undefined) dossier.type = type;
      if (statut) {
        dossier.statut = statut;
        // Statut « Clôturé » (et décisions finales) → filtre CLÔTURÉS ; « Archivé » → ARCHIVÉS
        const closedStatuts = new Set([
          'cloture',
          'decision_favorable',
          'decision_defavorable',
          'gain_cause',
          'rejet',
          'refuse',
        ]);
        if (statut === 'annule') {
          dossier.estArchive = true;
          dossier.estCloture = false;
        } else {
          dossier.estArchive = false;
          dossier.estCloture = closedStatuts.has(statut);
        }
      }

      // Synchroniser le statut partenaire (tableau transmittedTo) quand l'admin change le statut du dossier.
      // Cela permet aux filtres des espaces client/partenaire de réagir immédiatement.
      if (statut && Array.isArray(dossier.transmittedTo) && dossier.transmittedTo.length > 0) {
        if (statut === 'en_cours') {
          dossier.transmittedTo.forEach((t) => {
            t.status = 'accepted';
          });
        } else if (statut === 'refuse') {
          dossier.transmittedTo.forEach((t) => {
            t.status = 'refused';
          });
        }
      }

      if (priorite) dossier.priorite = priorite;
      if (dateEcheance) dossier.dateEcheance = dateEcheance;
      if (notes !== undefined) dossier.notes = notes;
      if (motifRefus !== undefined) dossier.motifRefus = motifRefus;
      if ((req.user.role === 'admin' || req.user.role === 'superadmin') && isPinned !== undefined && isPinned !== null) {
        const truthy = isPinned === true || isPinned === 'true' || isPinned === 1 || isPinned === '1';
        const falsy = isPinned === false || isPinned === 'false' || isPinned === 0 || isPinned === '0';
        if (truthy) {
          dossier.isPinned = true;
          dossier.pinnedAt = new Date();
          dossier.pinnedBy = req.user.id;
        } else if (falsy) {
          dossier.isPinned = false;
          dossier.pinnedAt = undefined;
          dossier.pinnedBy = undefined;
        }
      }

      // Stand-by (admin/superadmin uniquement) : suspend temporairement le traitement sans changer le statut métier
      if (req.user.role === 'admin' || req.user.role === 'superadmin') {
        if (isStandby !== undefined && isStandby !== null) {
          const truthy =
            isStandby === true ||
            isStandby === 'true' ||
            isStandby === 1 ||
            isStandby === '1';
          const falsy =
            isStandby === false ||
            isStandby === 'false' ||
            isStandby === 0 ||
            isStandby === '0';

          if (truthy) {
            dossier.isStandby = true;
            dossier.standbyAt = new Date();
            dossier.standbyBy = req.user.id;
            if (standbyReason !== undefined && standbyReason !== null) {
              const reason = String(standbyReason).trim();
              dossier.standbyReason = reason ? reason.slice(0, 500) : undefined;
            }
            if (standbyUntil !== undefined) {
              if (standbyUntil) {
                const d = new Date(standbyUntil);
                dossier.standbyUntil = Number.isNaN(d.getTime()) ? undefined : d;
              } else {
                dossier.standbyUntil = undefined;
              }
            }
          } else if (falsy) {
            dossier.isStandby = false;
            dossier.standbyReason = undefined;
            dossier.standbyAt = undefined;
            dossier.standbyBy = undefined;
            dossier.standbyUntil = undefined;
          }
        } else {
          if (dossier.isStandby && standbyReason !== undefined) {
            const reason = String(standbyReason || '').trim();
            dossier.standbyReason = reason ? reason.slice(0, 500) : undefined;
          }
          if (dossier.isStandby && standbyUntil !== undefined) {
            if (standbyUntil) {
              const d = new Date(standbyUntil);
              dossier.standbyUntil = Number.isNaN(d.getTime()) ? undefined : d;
            } else {
              dossier.standbyUntil = undefined;
            }
          }
        }
      }

      // Étapes supplémentaires (admin/superadmin uniquement, partenaire géré au-dessus)
      if (Array.isArray(bodyEtapesSupplementaires)) {
        dossier.etapesSupplementaires = bodyEtapesSupplementaires.map((e, idx) => ({
          id: e.id || e.label || `step_${idx}`,
          label: e.label || '',
          dateDebut: e.dateDebut ? new Date(e.dateDebut) : undefined,
          dateFin: e.dateFin ? new Date(e.dateFin) : (e.date ? new Date(e.date) : undefined),
          statut: e.statut || '',
          ordre: typeof e.ordre === 'number' ? e.ordre : idx,
          addedAt: e.addedAt ? new Date(e.addedAt) : new Date(),
          addedBy: e.addedBy || req.user.id
        }));
      }

      // Exonération des frais (admin / superadmin uniquement)
      let fraisExoneresJustGranted = false;
      if (req.user.role === 'admin' || req.user.role === 'superadmin') {
        const wasFraisExoneresBefore = !!dossier.fraisExoneres;
        if (fraisExoneres !== undefined && fraisExoneres !== null) {
          const truthy =
            fraisExoneres === true ||
            fraisExoneres === 'true' ||
            fraisExoneres === 1 ||
            fraisExoneres === '1';
          const falsy =
            fraisExoneres === false ||
            fraisExoneres === 'false' ||
            fraisExoneres === 0 ||
            fraisExoneres === '0';
          if (truthy) {
            dossier.fraisExoneres = true;
            dossier.fraisExoneresAt = new Date();
            dossier.fraisExoneresBy = req.user.id;
            dossier.tarificationPaiementEnPlusieursFoisAutorise = false;
            dossier.tarificationEcheances = [];
            if (bodyFraisExoneresMotif !== undefined && bodyFraisExoneresMotif !== null) {
              const m = String(bodyFraisExoneresMotif).trim();
              dossier.fraisExoneresMotif = m ? m.slice(0, 500) : undefined;
            }
            fraisExoneresJustGranted = !wasFraisExoneresBefore;
          } else if (falsy) {
            dossier.fraisExoneres = false;
            dossier.fraisExoneresAt = undefined;
            dossier.fraisExoneresBy = undefined;
            dossier.fraisExoneresMotif = undefined;
          }
        } else if (bodyFraisExoneresMotif !== undefined && dossier.fraisExoneres) {
          const m = String(bodyFraisExoneresMotif || '').trim();
          dossier.fraisExoneresMotif = m ? m.slice(0, 500) : undefined;
        }
      }

      // Montant manuel de tarification (admin / superadmin)
      if (isCabinetTarifRole && montantTarificationFixe !== undefined) {
        const rawAmount = typeof montantTarificationFixe === 'string'
          ? montantTarificationFixe.replace(',', '.').trim()
          : montantTarificationFixe;
        const parsedAmount = Number(rawAmount);
        if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
          return res.status(400).json({
            success: false,
            message: 'Le montant de tarification fixe est invalide.'
          });
        }

        if (parsedAmount === 0) {
          dossier.montantTarificationFixe = undefined;
          dossier.montantTarificationFixeAt = undefined;
          dossier.montantTarificationFixeBy = undefined;
          shouldUnsetMontantTarificationFixeFields = true;
        } else {
          dossier.montantTarificationFixe = parsedAmount;
          dossier.montantTarificationFixeAt = new Date();
          dossier.montantTarificationFixeBy = req.user.id;
          // Pas de choix client quand un montant manuel est défini.
          dossier.formuleTarifaire = undefined;
          dossier.formuleTarifaireChoisieAt = undefined;
          dossier.formuleTarifaireReminderSent = true;
          // Un montant manuel n'est pas une exonération.
          dossier.fraisExoneres = false;
          dossier.fraisExoneresAt = undefined;
          dossier.fraisExoneresBy = undefined;
          dossier.fraisExoneresMotif = undefined;
        }
      }

      // Devise de tarification (admin / superadmin)
      if (isCabinetTarifRole && tarificationDevise !== undefined) {
        const deviseValue = String(tarificationDevise || '').toUpperCase();
        if (deviseValue === 'EUR' || deviseValue === 'XOF') {
          dossier.tarificationDevise = deviseValue;
        }
      }

      // Tarifications multiples par prestations (admin / superadmin)
      if (isCabinetTarifRole && tarificationPrestations !== undefined) {
        if (!Array.isArray(tarificationPrestations)) {
          return res.status(400).json({
            success: false,
            message: 'Le format des prestations de tarification est invalide (tableau attendu).',
          });
        }
        const normalizedPrestations = tarificationPrestations
          .map((p) => ({
            label: String(p?.label || '').trim(),
            montant: Number(
              typeof p?.montant === 'string'
                ? String(p.montant).replace(',', '.').trim()
                : p?.montant
            ),
            statut: p?.statut === 'reglee' ? 'reglee' : 'a_regler',
          }))
          .filter((p) => p.label && Number.isFinite(p.montant) && p.montant >= 0)
          .slice(0, 50);

        dossier.tarificationPrestations = normalizedPrestations.map((p) => ({
          ...p,
          createdAt: new Date(),
          createdBy: req.user.id,
        }));

        // Dès qu'on fixe une liste de prestations, on neutralise le choix formule client.
        dossier.formuleTarifaire = undefined;
        dossier.formuleTarifaireChoisieAt = undefined;
        dossier.formuleTarifaireReminderSent = true;
      }

      // Statut de paiement tarification (admin / superadmin)
      if (
        (req.user.role === 'admin' || req.user.role === 'superadmin') &&
        paiementTarificationEffectue !== undefined &&
        paiementTarificationEffectue !== null
      ) {
        const truthy =
          paiementTarificationEffectue === true ||
          paiementTarificationEffectue === 'true' ||
          paiementTarificationEffectue === 1 ||
          paiementTarificationEffectue === '1';
        const falsy =
          paiementTarificationEffectue === false ||
          paiementTarificationEffectue === 'false' ||
          paiementTarificationEffectue === 0 ||
          paiementTarificationEffectue === '0';

        if (truthy) {
          dossier.paiementTarificationEffectue = true;
          dossier.paiementTarificationEffectueAt = new Date();
          dossier.paiementTarificationEffectueBy = req.user.id;
        } else if (falsy) {
          dossier.paiementTarificationEffectue = false;
          dossier.paiementTarificationEffectueAt = undefined;
          dossier.paiementTarificationEffectueBy = undefined;
        }
      }

      if (
        isCabinetTarifRole &&
        tarificationPaiementEnPlusieursFoisAutorise !== undefined &&
        tarificationPaiementEnPlusieursFoisAutorise !== null
      ) {
        const truthy =
          tarificationPaiementEnPlusieursFoisAutorise === true ||
          tarificationPaiementEnPlusieursFoisAutorise === 'true' ||
          tarificationPaiementEnPlusieursFoisAutorise === 1 ||
          tarificationPaiementEnPlusieursFoisAutorise === '1';
        const falsy =
          tarificationPaiementEnPlusieursFoisAutorise === false ||
          tarificationPaiementEnPlusieursFoisAutorise === 'false' ||
          tarificationPaiementEnPlusieursFoisAutorise === 0 ||
          tarificationPaiementEnPlusieursFoisAutorise === '0';

        if (truthy) {
          const referenceAmount = getTarificationReferenceAmount(dossier);
          if (referenceAmount <= TARIFICATION_INSTALLMENT_MIN_AMOUNT) {
            return res.status(400).json({
              success: false,
              message: `Le paiement en plusieurs fois n'est disponible qu'au-delà de ${TARIFICATION_INSTALLMENT_MIN_AMOUNT} EUR.`,
            });
          }
          dossier.tarificationPaiementEnPlusieursFoisAutorise = true;
        } else if (falsy) {
          dossier.tarificationPaiementEnPlusieursFoisAutorise = false;
          dossier.tarificationEcheances = [];
        }
      }

      if (isCabinetTarifRole && tarificationEcheances !== undefined) {
        if (!Array.isArray(tarificationEcheances)) {
          return res.status(400).json({
            success: false,
            message: 'Le format des échéances de tarification est invalide (tableau attendu).',
          });
        }

        const normalizedEcheances = normalizeTarificationEcheancesPayload(
          tarificationEcheances,
          dossier.tarificationEcheances,
          req.user.id
        );

        if (normalizedEcheances.length === 0) {
          dossier.tarificationEcheances = [];
          dossier.tarificationPaiementEnPlusieursFoisAutorise = false;
        } else {
          const referenceAmount = getTarificationReferenceAmount(dossier);
          if (referenceAmount <= TARIFICATION_INSTALLMENT_MIN_AMOUNT) {
            return res.status(400).json({
              success: false,
              message: `Le paiement en plusieurs fois n'est disponible qu'au-delà de ${TARIFICATION_INSTALLMENT_MIN_AMOUNT} EUR.`,
            });
          }
          if (normalizedEcheances.length < 2) {
            return res.status(400).json({
              success: false,
              message: 'Définissez au moins deux échéances pour un paiement en plusieurs fois.',
            });
          }

          const totalEcheances = normalizedEcheances.reduce(
            (sum, row) => sum + normalizeMontantTarificationFixe(row.montant),
            0
          );
          if (Math.abs(totalEcheances - referenceAmount) > 0.01) {
            return res.status(400).json({
              success: false,
              message: `Le total des échéances (${totalEcheances.toLocaleString('fr-FR', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })} EUR) doit correspondre au montant tarifaire (${referenceAmount.toLocaleString('fr-FR', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })} EUR).`,
            });
          }

          dossier.tarificationEcheances = normalizedEcheances;
          dossier.tarificationPaiementEnPlusieursFoisAutorise = true;
        }
      }

      if (
        dossier.tarificationPaiementEnPlusieursFoisAutorise &&
        getTarificationReferenceAmount(dossier) <= TARIFICATION_INSTALLMENT_MIN_AMOUNT
      ) {
        dossier.tarificationPaiementEnPlusieursFoisAutorise = false;
        dossier.tarificationEcheances = [];
      }

      // Gérer l'assignation (référent) - synchroniser teamMembers pour l'accès restreint
      if (assignedTo !== undefined) {
        const previousAssignedTo = dossier.assignedTo ? dossier.assignedTo.toString() : null;
        const leaderId = dossier.teamLeader
          ? (dossier.teamLeader._id || dossier.teamLeader).toString()
          : null;

        const removeFromTeamMembersIfNotLeader = (userId) => {
          if (!userId) return;
          const id = userId.toString();
          if (leaderId && leaderId === id) return;
          if (!Array.isArray(dossier.teamMembers) || dossier.teamMembers.length === 0) return;
          dossier.teamMembers = dossier.teamMembers.filter(
            (m) => (m._id || m).toString() !== id
          );
        };

        if (assignedTo === '' || assignedTo === null) {
          dossier.assignedTo = null;
          // Retrait de l'assignation → retirer aussi de l'équipe (sinon l'admin restreint garde l'accès)
          removeFromTeamMembersIfNotLeader(previousAssignedTo);
        } else {
          const assignedUser = await User.findById(assignedTo);
          if (!assignedUser) {
            return res.status(404).json({
              success: false,
              message: 'Membre de l\'équipe assigné non trouvé'
            });
          }
          // Vérifier que l'utilisateur assigné est un admin ou superadmin
          if (assignedUser.role !== 'admin' && assignedUser.role !== 'superadmin') {
            return res.status(400).json({
              success: false,
              message: 'Le dossier ne peut être assigné qu\'à un membre de l\'équipe (admin ou superadmin)'
            });
          }
          dossier.assignedTo = assignedTo;
          // Changement de référent : retirer l'ancien de l'équipe (sauf chef d'équipe)
          if (previousAssignedTo && previousAssignedTo !== assignedTo.toString()) {
            removeFromTeamMembersIfNotLeader(previousAssignedTo);
          }
          // Un référent assigné doit aussi faire partie de l'équipe dossier.
          const memberIds = (dossier.teamMembers || []).map((id) => (id._id || id).toString());
          if (!memberIds.includes(assignedTo.toString())) {
            dossier.teamMembers = [...(dossier.teamMembers || []), assignedTo];
          }
        }

        const nextAssignedTo = dossier.assignedTo ? dossier.assignedTo.toString() : null;
        if (previousAssignedTo !== nextAssignedTo) {
          dossier.assignmentHistory = dossier.assignmentHistory || [];
          dossier.assignmentHistory.push({
            from: previousAssignedTo,
            to: nextAssignedTo,
            changedBy: req.user.id,
            changedAt: new Date()
          });
        }
      }

      const dossierSnapshotAfterUpdate = {
        titre: (dossier.titre || '').trim(),
        description: dossier.description == null ? '' : String(dossier.description),
        categorie: dossier.categorie || '',
        type: dossier.type == null ? '' : String(dossier.type),
        statut: dossier.statut || '',
        priorite: dossier.priorite || '',
        notes: dossier.notes == null ? '' : String(dossier.notes),
        motifRefus: dossier.motifRefus == null ? '' : String(dossier.motifRefus),
        assignedTo: dossier.assignedTo ? dossier.assignedTo.toString() : null,
        dateEcheanceMs: dossier.dateEcheance ? new Date(dossier.dateEcheance).getTime() : null,
        etapesJson: JSON.stringify(dossier.etapesSupplementaires || []),
        fraisExoneres: !!dossier.fraisExoneres,
        fraisExoneresMotif: dossier.fraisExoneresMotif == null ? '' : String(dossier.fraisExoneresMotif),
        montantTarificationFixe: normalizeMontantTarificationFixe(dossier.montantTarificationFixe),
        tarificationPrestationsJson: JSON.stringify(dossier.tarificationPrestations || []),
        tarificationInstallmentPlanJson: serializeTarificationInstallmentPlan(dossier.tarificationEcheances),
        paiementTarificationEffectue: !!dossier.paiementTarificationEffectue,
        isStandby: !!dossier.isStandby,
        standbyReason: dossier.standbyReason == null ? '' : String(dossier.standbyReason),
        standbyUntilMs: dossier.standbyUntil ? new Date(dossier.standbyUntil).getTime() : null,
        isPinned: !!dossier.isPinned
      };

      const onlyTitreRenamed =
        dossierSnapshotBeforeUpdate.titre !== dossierSnapshotAfterUpdate.titre &&
        dossierSnapshotBeforeUpdate.description === dossierSnapshotAfterUpdate.description &&
        dossierSnapshotBeforeUpdate.categorie === dossierSnapshotAfterUpdate.categorie &&
        dossierSnapshotBeforeUpdate.type === dossierSnapshotAfterUpdate.type &&
        dossierSnapshotBeforeUpdate.statut === dossierSnapshotAfterUpdate.statut &&
        dossierSnapshotBeforeUpdate.priorite === dossierSnapshotAfterUpdate.priorite &&
        dossierSnapshotBeforeUpdate.notes === dossierSnapshotAfterUpdate.notes &&
        dossierSnapshotBeforeUpdate.motifRefus === dossierSnapshotAfterUpdate.motifRefus &&
        dossierSnapshotBeforeUpdate.assignedTo === dossierSnapshotAfterUpdate.assignedTo &&
        dossierSnapshotBeforeUpdate.dateEcheanceMs === dossierSnapshotAfterUpdate.dateEcheanceMs &&
        dossierSnapshotBeforeUpdate.etapesJson === dossierSnapshotAfterUpdate.etapesJson;

      // Édition des seules étapes (jalons) : pas de changement de statut métier → pas de SMS client
      const onlyEtapesEdited =
        dossierSnapshotBeforeUpdate.etapesJson !== dossierSnapshotAfterUpdate.etapesJson &&
        dossierSnapshotBeforeUpdate.titre === dossierSnapshotAfterUpdate.titre &&
        dossierSnapshotBeforeUpdate.description === dossierSnapshotAfterUpdate.description &&
        dossierSnapshotBeforeUpdate.categorie === dossierSnapshotAfterUpdate.categorie &&
        dossierSnapshotBeforeUpdate.type === dossierSnapshotAfterUpdate.type &&
        dossierSnapshotBeforeUpdate.statut === dossierSnapshotAfterUpdate.statut &&
        dossierSnapshotBeforeUpdate.priorite === dossierSnapshotAfterUpdate.priorite &&
        dossierSnapshotBeforeUpdate.notes === dossierSnapshotAfterUpdate.notes &&
        dossierSnapshotBeforeUpdate.motifRefus === dossierSnapshotAfterUpdate.motifRefus &&
        dossierSnapshotBeforeUpdate.assignedTo === dossierSnapshotAfterUpdate.assignedTo &&
        dossierSnapshotBeforeUpdate.dateEcheanceMs === dossierSnapshotAfterUpdate.dateEcheanceMs;

      const standbyFieldsChanged =
        dossierSnapshotBeforeUpdate.isStandby !== dossierSnapshotAfterUpdate.isStandby ||
        dossierSnapshotBeforeUpdate.standbyReason !== dossierSnapshotAfterUpdate.standbyReason ||
        dossierSnapshotBeforeUpdate.standbyUntilMs !== dossierSnapshotAfterUpdate.standbyUntilMs;

      const onlyStandbySettingChanged =
        standbyFieldsChanged &&
        dossierSnapshotBeforeUpdate.titre === dossierSnapshotAfterUpdate.titre &&
        dossierSnapshotBeforeUpdate.description === dossierSnapshotAfterUpdate.description &&
        dossierSnapshotBeforeUpdate.categorie === dossierSnapshotAfterUpdate.categorie &&
        dossierSnapshotBeforeUpdate.type === dossierSnapshotAfterUpdate.type &&
        dossierSnapshotBeforeUpdate.statut === dossierSnapshotAfterUpdate.statut &&
        dossierSnapshotBeforeUpdate.priorite === dossierSnapshotAfterUpdate.priorite &&
        dossierSnapshotBeforeUpdate.notes === dossierSnapshotAfterUpdate.notes &&
        dossierSnapshotBeforeUpdate.motifRefus === dossierSnapshotAfterUpdate.motifRefus &&
        dossierSnapshotBeforeUpdate.assignedTo === dossierSnapshotAfterUpdate.assignedTo &&
        dossierSnapshotBeforeUpdate.dateEcheanceMs === dossierSnapshotAfterUpdate.dateEcheanceMs &&
        dossierSnapshotBeforeUpdate.etapesJson === dossierSnapshotAfterUpdate.etapesJson;

      const onlyPinnedChanged =
        dossierSnapshotBeforeUpdate.isPinned !== dossierSnapshotAfterUpdate.isPinned &&
        dossierSnapshotBeforeUpdate.titre === dossierSnapshotAfterUpdate.titre &&
        dossierSnapshotBeforeUpdate.description === dossierSnapshotAfterUpdate.description &&
        dossierSnapshotBeforeUpdate.categorie === dossierSnapshotAfterUpdate.categorie &&
        dossierSnapshotBeforeUpdate.type === dossierSnapshotAfterUpdate.type &&
        dossierSnapshotBeforeUpdate.statut === dossierSnapshotAfterUpdate.statut &&
        dossierSnapshotBeforeUpdate.priorite === dossierSnapshotAfterUpdate.priorite &&
        dossierSnapshotBeforeUpdate.notes === dossierSnapshotAfterUpdate.notes &&
        dossierSnapshotBeforeUpdate.motifRefus === dossierSnapshotAfterUpdate.motifRefus &&
        dossierSnapshotBeforeUpdate.assignedTo === dossierSnapshotAfterUpdate.assignedTo &&
        dossierSnapshotBeforeUpdate.dateEcheanceMs === dossierSnapshotAfterUpdate.dateEcheanceMs &&
        dossierSnapshotBeforeUpdate.etapesJson === dossierSnapshotAfterUpdate.etapesJson &&
        !standbyFieldsChanged;

      const tarificationFieldsChanged =
        dossierSnapshotBeforeUpdate.fraisExoneres !== dossierSnapshotAfterUpdate.fraisExoneres ||
        dossierSnapshotBeforeUpdate.fraisExoneresMotif !== dossierSnapshotAfterUpdate.fraisExoneresMotif ||
        dossierSnapshotBeforeUpdate.montantTarificationFixe !== dossierSnapshotAfterUpdate.montantTarificationFixe ||
        dossierSnapshotBeforeUpdate.tarificationPrestationsJson !==
          dossierSnapshotAfterUpdate.tarificationPrestationsJson ||
        dossierSnapshotBeforeUpdate.tarificationInstallmentPlanJson !==
          dossierSnapshotAfterUpdate.tarificationInstallmentPlanJson ||
        dossierSnapshotBeforeUpdate.paiementTarificationEffectue !== dossierSnapshotAfterUpdate.paiementTarificationEffectue ||
        shouldNotifyTarificationClientNow ||
        shouldRetractTarificationChoiceRequest;

      const onlyTarificationSettingChanged =
        tarificationFieldsChanged &&
        dossierSnapshotBeforeUpdate.titre === dossierSnapshotAfterUpdate.titre &&
        dossierSnapshotBeforeUpdate.description === dossierSnapshotAfterUpdate.description &&
        dossierSnapshotBeforeUpdate.categorie === dossierSnapshotAfterUpdate.categorie &&
        dossierSnapshotBeforeUpdate.type === dossierSnapshotAfterUpdate.type &&
        dossierSnapshotBeforeUpdate.statut === dossierSnapshotAfterUpdate.statut &&
        dossierSnapshotBeforeUpdate.priorite === dossierSnapshotAfterUpdate.priorite &&
        dossierSnapshotBeforeUpdate.notes === dossierSnapshotAfterUpdate.notes &&
        dossierSnapshotBeforeUpdate.motifRefus === dossierSnapshotAfterUpdate.motifRefus &&
        dossierSnapshotBeforeUpdate.assignedTo === dossierSnapshotAfterUpdate.assignedTo &&
        dossierSnapshotBeforeUpdate.dateEcheanceMs === dossierSnapshotAfterUpdate.dateEcheanceMs &&
        dossierSnapshotBeforeUpdate.etapesJson === dossierSnapshotAfterUpdate.etapesJson &&
        !standbyFieldsChanged;

      const onlyAssignmentChanged =
        dossierSnapshotBeforeUpdate.assignedTo !== dossierSnapshotAfterUpdate.assignedTo &&
        dossierSnapshotBeforeUpdate.titre === dossierSnapshotAfterUpdate.titre &&
        dossierSnapshotBeforeUpdate.description === dossierSnapshotAfterUpdate.description &&
        dossierSnapshotBeforeUpdate.categorie === dossierSnapshotAfterUpdate.categorie &&
        dossierSnapshotBeforeUpdate.type === dossierSnapshotAfterUpdate.type &&
        dossierSnapshotBeforeUpdate.statut === dossierSnapshotAfterUpdate.statut &&
        dossierSnapshotBeforeUpdate.priorite === dossierSnapshotAfterUpdate.priorite &&
        dossierSnapshotBeforeUpdate.notes === dossierSnapshotAfterUpdate.notes &&
        dossierSnapshotBeforeUpdate.motifRefus === dossierSnapshotAfterUpdate.motifRefus &&
        dossierSnapshotBeforeUpdate.dateEcheanceMs === dossierSnapshotAfterUpdate.dateEcheanceMs &&
        dossierSnapshotBeforeUpdate.etapesJson === dossierSnapshotAfterUpdate.etapesJson &&
        !standbyFieldsChanged &&
        dossierSnapshotBeforeUpdate.fraisExoneres === dossierSnapshotAfterUpdate.fraisExoneres &&
        dossierSnapshotBeforeUpdate.fraisExoneresMotif === dossierSnapshotAfterUpdate.fraisExoneresMotif &&
        dossierSnapshotBeforeUpdate.montantTarificationFixe === dossierSnapshotAfterUpdate.montantTarificationFixe &&
        dossierSnapshotBeforeUpdate.paiementTarificationEffectue === dossierSnapshotAfterUpdate.paiementTarificationEffectue;

      if (shouldRetractTarificationChoiceRequest) {
        if (!dossier.tarificationNotificationSentAt) {
          return res.status(400).json({
            success: false,
            message: 'Aucune notification tarification enregistrée pour ce dossier : rien à rétracter.',
          });
        }
        if (dossier.formuleTarifaire) {
          return res.status(400).json({
            success: false,
            message:
              'Le client a déjà enregistré un choix de formule : la demande ne peut plus être rétractée.',
          });
        }
        if (normalizeMontantTarificationFixe(dossier.montantTarificationFixe) > 0) {
          return res.status(400).json({
            success: false,
            message:
              'Un montant de tarification fixe est défini pour ce dossier : retirez-le d’abord si vous souhaitez annuler ce type de demande.',
          });
        }
        if (dossier.paiementTarificationEffectue) {
          return res.status(400).json({
            success: false,
            message: 'Le paiement tarification est déjà enregistré comme effectué.',
          });
        }
      }

      await dossier.save();

      if (shouldUnsetMontantTarificationFixeFields) {
        await Dossier.updateOne(
          { _id: dossier._id },
          { $unset: { montantTarificationFixe: 1, montantTarificationFixeAt: 1, montantTarificationFixeBy: 1 } }
        );
      }

      if (shouldRetractTarificationChoiceRequest) {
        await Dossier.updateOne(
          { _id: dossier._id },
          { $unset: { tarificationNotificationSentAt: 1, tarificationLastNotifySummary: 1 } }
        );
        let retractClientUserId = null;
        if (dossier.user) {
          retractClientUserId = dossier.user._id ? dossier.user._id.toString() : dossier.user.toString();
        } else if (dossier.clientEmail) {
          try {
            const u = await User.findOne({
              email: String(dossier.clientEmail).trim().toLowerCase(),
            }).select('_id');
            if (u) retractClientUserId = u._id.toString();
          } catch (e) {
            console.warn('Rétractation tarification : recherche utilisateur par email:', e?.message || e);
          }
        }
        if (retractClientUserId) {
          const dTitle = dossier.titre || dossier.numero || 'votre dossier';
          await createNotification(
            retractClientUserId,
            'tarification_choice_retracted',
            'Demande tarification retirée',
            `Ada Papers a retiré la dernière demande d’action tarification envoyée pour le dossier « ${dTitle} ». Vous pouvez ignorer le message précédent ; une nouvelle demande pourra vous être adressée ultérieurement.`,
            '/client/tarification',
            {
              dossierId: dossier._id.toString(),
              retractedBy: req.user.id?.toString?.() || String(req.user.id),
            }
          );
        }
      }

      // Recharger le dossier avec les données peuplées pour les notifications
      const dossierForNotification = await Dossier.findById(dossier._id)
        .populate('user', 'firstName lastName email phone profilePhoto')
        .populate('assignedTo', 'firstName lastName email');

      const newAssignedToResolved = dossierSnapshotAfterUpdate.assignedTo || null;

      // Notifier toutes les parties concernées lors d'une modification
      // Cette fonction gère les notifications pour tous les rôles (admin, consulat, avocat)
      await notifyDossierModification(dossierForNotification, req.user, {
        oldStatut,
        newStatut: statut,
        oldAssignedTo,
        newAssignedTo: newAssignedToResolved,
        onlyAssignmentChanged,
        skipSms:
          skipMontantSilentNotify ||
          onlyTitreRenamed ||
          onlyEtapesEdited ||
          onlyStandbySettingChanged ||
          onlyTarificationSettingChanged ||
          onlyPinnedChanged,
        skipClientEtapesOnlyNotify: onlyEtapesEdited,
        skipClientTarificationOnlyNotify:
          onlyTarificationSettingChanged || skipMontantSilentNotify || onlyPinnedChanged,
        skipAllPingAndSms: skipMontantSilentNotify,
      });

      // Automations de statut
      if (statut && statut !== oldStatut) {
        triggerAutomations(dossierForNotification, oldStatut, statut).catch((err) =>
          console.error('[automations] Erreur declenchement:', err.message)
        );
      }

      // Pour les admins, créer aussi des notifications spécifiques au client (logique existante)
      if ((req.user.role === 'admin' || req.user.role === 'superadmin') && !skipMontantSilentNotify) {
        let userId = null;
        
        // Si le dossier a un user associé
        if (dossierForNotification.user) {
          userId = dossierForNotification.user._id ? dossierForNotification.user._id.toString() : dossierForNotification.user.toString();
        } 
        // Sinon, chercher l'utilisateur par email (clientEmail)
        else if (dossierForNotification.clientEmail) {
          try {
            const userByEmail = await User.findOne({ email: dossierForNotification.clientEmail.toLowerCase() });
            if (userByEmail) {
              userId = userByEmail._id.toString();
            }
          } catch (err) {
            console.error('Erreur lors de la recherche de l\'utilisateur par email:', err);
          }
        }
        
        // Demande publique sans compte : e-mail de suivi à chaque changement de statut.
        if (statut && statut !== oldStatut && dossierForNotification.suiviToken && dossierForNotification.clientEmail && !dossierForNotification.user) {
          try {
            const newStatutLabelGuest = statutLabelForDossier(dossierForNotification, statut);
            const frontUrlGuest = (getPrimaryFrontendUrl() || '').replace(/\/+$/, '');
            const suiviUrlGuest = `${frontUrlGuest}/suivi/${dossierForNotification.suiviToken}`;
            const prenomGuest = dossierForNotification.clientPrenom || '';
            await sendTemplatedTransactionalEmail({
              templateCode: 'dossier_suivi_statut',
              eventKey: 'dossier_suivi_statut',
              to: dossierForNotification.clientEmail,
              toName: `${dossierForNotification.clientPrenom || ''} ${dossierForNotification.clientNom || ''}`.trim() || dossierForNotification.clientEmail,
              variables: { prenom: prenomGuest, titre: dossierForNotification.titre || 'votre dossier', statut: newStatutLabelGuest, suiviUrl: suiviUrlGuest },
              fallback: {
                subject: `Votre dossier a évolué : ${newStatutLabelGuest} - Ada Papers`,
                htmlContent: `<p>Bonjour ${escapeHtml(prenomGuest || '')},</p><p>Votre dossier « ${escapeHtml(dossierForNotification.titre || '')} » est passé à l'étape : <strong>${escapeHtml(newStatutLabelGuest)}</strong>.</p><p>Suivez son avancement et déposez les documents demandés depuis votre lien de suivi : <a href="${escapeHtml(suiviUrlGuest)}">${escapeHtml(suiviUrlGuest)}</a></p>`,
                textContent: `Bonjour ${prenomGuest || ''},

Votre dossier "${dossierForNotification.titre || ''}" est passé à l'étape : ${newStatutLabelGuest}.
Suivi : ${suiviUrlGuest}`,
              },
            });
          } catch (e) { console.error('⚠️ Email suivi statut (guest):', e.message || e); }
        }

        // Si on a trouvé un userId, créer les notifications
        if (userId) {
          // Notification si le statut a changé
          if (statut && statut !== oldStatut) {
          const oldStatutLabel = statutLabelForDossier(dossierForNotification, oldStatut);
          const newStatutLabel = statutLabelForDossier(dossierForNotification, statut);

          // Utiliser le message personnalisé si fourni, sinon générer un message par défaut
          const messageNotification = notificationMessage && notificationMessage.trim() 
            ? notificationMessage.trim()
            : `Le statut de votre dossier "${dossierForNotification.titre}" a été modifié de "${oldStatutLabel}" à "${newStatutLabel}".`;
          
          const titreNotification = `Statut du dossier modifié : ${newStatutLabel}`;
          
          console.log('📧 Création de notification pour utilisateur:', userId, 'Message:', messageNotification);
          
          await createNotification(
            userId,
            'dossier_status_changed',
            titreNotification,
            messageNotification,
            `/client/dossiers`,
            { dossierId: dossierForNotification._id.toString(), oldStatut, newStatut: statut }
          );

            console.log('✅ Notification créée avec succès');

          // Notification WhatsApp si le client a une conversation active
          try {
            const WhatsappConversation = require('../models/WhatsappConversation');
            const { sendWhatsAppTemplate } = require('../services/whatsappService');
            const User = require('../models/User');
            const userForWa = await User.findById(userId).select('phone whatsappPhone firstName').lean();
            if (userForWa) {
              const phone = userForWa.whatsappPhone || userForWa.phone || '';
              if (phone) {
                const phoneAlt = phone.startsWith('+') ? phone.slice(1) : '+' + phone;
                const waConv = await WhatsappConversation.findOne({ phone: { $in: [phone, phoneAlt] } });
                if (waConv) {
                  const prenomWa = userForWa.firstName || 'Madame/Monsieur';
                  const titreDossierWa = dossierForNotification.titre || 'votre dossier';
                  await sendWhatsAppTemplate(phone, 'dossier_status_changed', [prenomWa, titreDossierWa, newStatutLabel]);
                  console.log(`📲 WhatsApp statut dossier envoye a ${phone}`);
                }
              }
            }
          } catch (waErr) {
            console.warn('[WhatsApp] Notification statut dossier:', waErr.message);
          }
          }
          
          // ⚠️ Ne plus notifier le client sur les changements d'assignation de dossier
          // (ni assignation ni retrait d'assignation)
          
          // Notification générale si d'autres modifications (pas si seules les étapes ont changé)
          if (
            !onlyEtapesEdited &&
            !onlyStandbySettingChanged &&
            !onlyTarificationSettingChanged &&
            !onlyPinnedChanged &&
            (!statut || statut === oldStatut)
          ) {
            if (assignedTo === undefined || assignedTo === oldAssignedTo) {
              await createNotification(
                userId,
                'dossier_updated',
                'Dossier modifié',
                `Votre dossier "${dossierForNotification.titre}" a été modifié par l'administrateur.`,
                `/client/dossiers`,
                { dossierId: dossierForNotification._id.toString() }
              );
            }
          }
        } else {
          console.warn('⚠️ Impossible de créer une notification : aucun utilisateur trouvé pour le dossier', dossierForNotification._id);
        }
      }

      // Client informé lors d'une nouvelle exonération des frais de tarification
      // (éviter le doublon si notifyTarificationClient est aussi envoyé dans la même requête)
      if (
        fraisExoneresJustGranted &&
        !isMontantTarificationPatch &&
        !shouldNotifyTarificationClientNow &&
        (req.user.role === 'admin' || req.user.role === 'superadmin')
      ) {
        try {
          let userIdExo = null;
          if (dossierForNotification.user) {
            userIdExo = dossierForNotification.user._id
              ? dossierForNotification.user._id.toString()
              : dossierForNotification.user.toString();
          } else if (dossierForNotification.clientEmail) {
            const u = await User.findOne({
              email: String(dossierForNotification.clientEmail).toLowerCase()
            });
            if (u) userIdExo = u._id.toString();
          }
          if (userIdExo) {
            const dossierTitle =
              dossierForNotification.titre ||
              dossierForNotification.numero ||
              'votre dossier';
            const motif =
              dossierForNotification.fraisExoneresMotif &&
              String(dossierForNotification.fraisExoneresMotif).trim();
            const baseMsg =
              `Vous êtes exonéré(e) des frais de prise en charge de votre dossier « ${dossierTitle} ». Aucune formule n’est à sélectionner dans l’espace Tarification. Les éventuelles frais d'envoi postal demeurent à votre charge.`;
            const messageExo = motif
              ? `${baseMsg} Précision de l’équipe : ${motif}`
              : baseMsg;
            await createNotification(
              userIdExo,
              'frais_tarification_exoneres',
              'Frais de tarification exonérés',
              messageExo,
              '/client/tarification',
              {
                dossierId: dossierForNotification._id.toString(),
                ...(motif ? { fraisExoneresMotif: motif.slice(0, 200) } : {})
              }
            );
            const mailUserExo = await User.findById(userIdExo).select('email firstName');
            if (
              mailUserExo?.email &&
              String(mailUserExo.email).trim() &&
              !dossierForNotification.isStandby
            ) {
              await sendTransactionalEmail({
                to: mailUserExo.email,
                toName: mailUserExo.firstName || '',
                subject: 'Frais de tarification exonérés - Ada Papers',
                htmlContent: `<p>${escapeHtml(messageExo).replace(/\n/g, '<br/>')}</p><p>Cette information est également consultable dans votre espace client, rubrique Tarification.</p>`,
                textContent: `${messageExo}

Cette information est également consultable dans votre espace client, rubrique Tarification.`,
              });
            }
          }
        } catch (exoErr) {
          console.error('⚠️ Notification exonération frais non envoyée:', exoErr);
        }
      }

      // Notification tarification envoyée à la demande de l’équipe Ada Papers (admin / superadmin)
      if (shouldNotifyTarificationClientNow && isCabinetTarifRole) {
        try {
          let clientUserId = null;
          if (dossierForNotification.user) {
            clientUserId = dossierForNotification.user._id
              ? dossierForNotification.user._id.toString()
              : dossierForNotification.user.toString();
          } else if (dossierForNotification.clientEmail) {
            const userByEmail = await User.findOne({
              email: String(dossierForNotification.clientEmail).toLowerCase()
            }).select('_id');
            if (userByEmail) clientUserId = userByEmail._id.toString();
          }

          if (clientUserId) {
            const dossierTitle = dossierForNotification.titre || dossierForNotification.numero || 'votre dossier';
            const montantFixe = normalizeMontantTarificationFixe(dossierForNotification.montantTarificationFixe);
            const prestations = Array.isArray(dossierForNotification.tarificationPrestations)
              ? dossierForNotification.tarificationPrestations
              : [];
            let titreTarif = 'Choisissez votre formule tarifaire';
            let messageTarif = `Une information de tarification est disponible dans votre espace client, rubrique Tarification.`;

            if (dossierForNotification.fraisExoneres) {
              const motif = dossierForNotification.fraisExoneresMotif
                ? String(dossierForNotification.fraisExoneresMotif).trim()
                : '';
              titreTarif = 'Frais de tarification exonérés';
              messageTarif = motif
                ? `Vous êtes exonéré(e) des frais de tarification pour le dossier « ${dossierTitle} ». Motif : ${motif}`
                : `Vous êtes exonéré(e) des frais de tarification pour le dossier « ${dossierTitle} ».`;
            } else if (montantFixe > 0) {
              const amountText = montantFixe.toLocaleString('fr-FR', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2
              });
              titreTarif = 'Montant du paiement convenu avec Ada Papers.';
              messageTarif = `Pour le dossier « ${dossierTitle} », le montant à payer a été fixé à ${amountText} ${dossierForNotification.tarificationDevise || 'EUR'}.`;
            } else if (prestations.length > 0) {
              const lines = prestations
                .slice(0, 20)
                .map((p) => {
                  const m = Number(p?.montant || 0);
                  const amountText = m.toLocaleString('fr-FR', {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  });
                  return `- ${String(p?.label || 'Prestation')} : ${amountText} ${dossierForNotification.tarificationDevise || 'EUR'}`;
                });
              const total = prestations.reduce((acc, p) => acc + Number(p?.montant || 0), 0);
              const totalText = total.toLocaleString('fr-FR', {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              });
              titreTarif = 'Tarification par prestations';
              messageTarif = `Pour le dossier « ${dossierTitle} », plusieurs prestations de tarification ont été définies :\n${lines.join(
                '\n'
              )}\n\nTotal: ${totalText} ${dossierForNotification.tarificationDevise || 'EUR'}.`;
            } else if (dossierForNotification.formuleTarifaire) {
              const formuleLabel =
                dossierForNotification.formuleTarifaire === 'premium'
                  ? 'Tawfekh (Premium)'
                  : 'Standard';
              titreTarif = 'Tarification - formule enregistrée';
              messageTarif = `Pour le dossier « ${dossierTitle} », la formule « ${formuleLabel} » est déjà enregistrée sur votre compte. Merci de procéder au réglement.`;
            }

            const tarifMsgExtra =
              tarificationClientMessage != null && String(tarificationClientMessage).trim()
                ? String(tarificationClientMessage).trim().slice(0, 2000)
                : '';
            if (tarifMsgExtra) {
              messageTarif = `${messageTarif}\n\n- Message de l’équipe -\n${tarifMsgExtra}`;
            }

            await createNotification(
              clientUserId,
              'tarification_choice_requested',
              titreTarif,
              messageTarif,
              '/client/tarification',
              {
                dossierId: dossierForNotification._id.toString(),
                ...(tarifMsgExtra ? { tarificationClientMessage: tarifMsgExtra.slice(0, 500) } : {})
              }
            );

            const mailUserTarif = await User.findById(clientUserId).select('email firstName');
            if (
              mailUserTarif?.email &&
              String(mailUserTarif.email).trim() &&
              !dossierForNotification.isStandby
            ) {
              await sendTransactionalEmail({
                to: mailUserTarif.email,
                toName: mailUserTarif.firstName || '',
                subject: `${titreTarif} - Ada Papers`,
                htmlContent: `<p>${escapeHtml(messageTarif).replace(/\n/g, '<br/>')}</p><p>Nous vous remercions de réaliser les actions demandées depuis votre espace client dans les meilleurs délais.</p>`,
                textContent: `${messageTarif}

Nous vous remercions de réaliser les actions demandées depuis votre espace client dans les meilleurs délais.`,
              });
            }

            dossier.tarificationNotificationSentAt = new Date();
            dossier.tarificationLastNotifySummary = String(messageTarif || '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 2000);
            await dossier.save();
          } else {
            console.warn('⚠️ Notification tarification non envoyée: client introuvable pour ce dossier', dossier._id);
          }
        } catch (tarifErr) {
          console.error('⚠️ Notification tarification manuelle non envoyée:', tarifErr);
        }
      }

      const installmentPlanChanged =
        dossierSnapshotBeforeUpdate.tarificationInstallmentPlanJson !==
        dossierSnapshotAfterUpdate.tarificationInstallmentPlanJson;
      const shouldNotifyTarificationInstallmentPlan =
        isCabinetTarifRole &&
        installmentPlanChanged &&
        Array.isArray(dossierForNotification?.tarificationEcheances) &&
        dossierForNotification.tarificationEcheances.length >= 2;

      if (shouldNotifyTarificationInstallmentPlan) {
        try {
          let clientUserId = null;
          if (dossierForNotification.user) {
            clientUserId = dossierForNotification.user._id
              ? dossierForNotification.user._id.toString()
              : dossierForNotification.user.toString();
          } else if (dossierForNotification.clientEmail) {
            const userByEmail = await User.findOne({
              email: String(dossierForNotification.clientEmail).toLowerCase(),
            }).select('_id');
            if (userByEmail) clientUserId = userByEmail._id.toString();
          }

          if (clientUserId) {
            const dossierTitle =
              dossierForNotification.titre || dossierForNotification.numero || 'votre dossier';
            const messageInstallments = buildTarificationInstallmentPlanMessage(
              dossierTitle,
              dossierForNotification.tarificationEcheances,
              dossierForNotification.tarificationDevise
            );

            await createNotification(
              clientUserId,
              'tarification_installment_plan',
              'Échéances de tarification définies',
              messageInstallments,
              '/client/tarification',
              {
                dossierId: dossierForNotification._id.toString(),
                installmentCount: dossierForNotification.tarificationEcheances.length,
              }
            );

            const mailUserInstallments = await User.findById(clientUserId).select('email firstName');
            if (
              mailUserInstallments?.email &&
              String(mailUserInstallments.email).trim() &&
              !dossierForNotification.isStandby
            ) {
              await sendTransactionalEmail({
                to: mailUserInstallments.email,
                toName: mailUserInstallments.firstName || '',
                subject: 'Échéances de tarification - Ada Papers',
                htmlContent: `<p>${escapeHtml(messageInstallments).replace(/\n/g, '<br/>')}</p><p>Consultez la rubrique Tarification de votre espace client pour le détail et les modalités de paiement.</p>`,
                textContent: `${messageInstallments}

Consultez la rubrique Tarification de votre espace client pour le détail et les modalités de paiement.`,
              });
            }
          }
        } catch (installmentErr) {
          console.error('⚠️ Notification échéances tarification non envoyée:', installmentErr);
        }
      }

      // Logger l'action
      try {
        const Log = require('../models/Log');
        await Log.create({
          action: 'dossier_updated',
          user: req.user.id,
          userEmail: req.user.email,
          description: `${req.user.email} a modifié le dossier "${dossier.titre}"`,
          ipAddress: req.ip || req.connection.remoteAddress || req.headers['x-forwarded-for'],
          userAgent: req.get('user-agent'),
          metadata: {
            dossierId: dossier._id.toString(),
            titre: dossier.titre
          }
        });
      } catch (logError) {
        console.error('Erreur lors de l\'enregistrement du log:', logError);
      }


      const dossierPopulated = await Dossier.findById(dossier._id)
        .populate('user', 'firstName lastName email phone profilePhoto')
        .populate('createdBy', 'firstName lastName email');

      res.json({
        success: true,
        message: 'Dossier mis à jour avec succès',
        dossier: dossierPopulated
      });
    } catch (error) {
      console.error('Erreur lors de la mise à jour du dossier:', error);
      res.status(500).json({
        success: false,
        message: 'Erreur serveur',
        error: error.message
      });
    }
  }
);

// @route   PATCH /api/user/dossiers/:id/cancel
// @desc    Annuler un dossier (client seulement)
// @access  Private
router.patch('/:id/cancel', protect, async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id);

    if (!dossier) {
      return res.status(404).json({
        success: false,
        message: 'Dossier non trouvé'
      });
    }

    // Vérifier que l'utilisateur est le propriétaire du dossier
    const userId = req.user.id;
    const dossierUserId = dossier.user ? (dossier.user._id ? dossier.user._id.toString() : dossier.user.toString()) : null;
    
    if (dossierUserId !== userId) {
      return res.status(403).json({
        success: false,
        message: 'Vous n\'avez pas la permission d\'annuler ce dossier'
      });
    }

    // Vérifier que le dossier n'est pas déjà annulé ou dans un statut final
    const statutsFinaux = ['annule', 'decision_favorable', 'decision_defavorable', 'rejet', 'gain_cause'];
    if (statutsFinaux.includes(dossier.statut)) {
      return res.status(400).json({
        success: false,
        message: 'Ce dossier ne peut pas être annulé car il est déjà dans un statut final'
      });
    }

    // Mettre à jour le statut à "annule"
    dossier.statut = 'annule';
    dossier.notes = (dossier.notes || '') + `\n\n[Dossier annulé par le client le ${new Date().toLocaleDateString('fr-FR')}]`;
    await dossier.save();

    // Notifier les admins
    try {
      const admins = await User.find({
        role: { $in: ['admin', 'superadmin'] },
        isActive: true
      });

      for (const admin of admins) {
        await createNotification(
          admin._id.toString(),
          'dossier_cancelled',
          'Dossier annulé par le client',
          `${req.user.firstName} ${req.user.lastName} (${req.user.email}) a annulé le dossier "${dossier.titre}".`,
          `/admin/dossiers/${dossier._id}`,
          { 
            dossierId: dossier._id.toString(), 
            titre: dossier.titre,
            clientId: userId,
            clientEmail: req.user.email
          }
        );
      }
      console.log(`✅ Notifications envoyées à ${admins.length} administrateur(s) pour l'annulation du dossier`);
    } catch (notifError) {
      console.error('❌ Erreur lors de la notification des admins:', notifError);
    }

    // Logger l'action
    try {
      const Log = require('../models/Log');
      await Log.create({
        action: 'dossier_cancelled',
        user: userId,
        userEmail: req.user.email,
        description: `${req.user.email} a annulé le dossier "${dossier.titre}"`,
        ipAddress: req.ip || req.connection.remoteAddress || req.headers['x-forwarded-for'],
        userAgent: req.get('user-agent'),
        metadata: {
          dossierId: dossier._id.toString(),
          titre: dossier.titre
        }
      });
    } catch (logError) {
      console.error('Erreur lors de l\'enregistrement du log:', logError);
    }

    const dossierPopulated = await Dossier.findById(dossier._id)
      .populate('user', 'firstName lastName email phone profilePhoto')
      .populate('createdBy', 'firstName lastName email');

    res.json({
      success: true,
      message: 'Dossier annulé avec succès',
      dossier: dossierPopulated
    });
  } catch (error) {
    console.error('Erreur lors de l\'annulation du dossier:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: error.message
    });
  }
});

// @route   DELETE /api/user/dossiers/:id
// @desc    Supprimer un dossier
// @access  Private/Admin
router.delete('/:id', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id)
      .populate('user', 'firstName lastName email profilePhoto')
      .populate('createdBy', 'firstName lastName email');

    if (!dossier) {
      return res.status(404).json({
        success: false,
        message: 'Dossier non trouvé'
      });
    }

    // Ajouter le dossier à la corbeille avant suppression
    try {
      const Trash = require('../models/Trash');
      const dossierData = dossier.toObject();
      
      await Trash.create({
        itemType: 'dossier',
        originalId: dossier._id,
        itemData: dossierData,
        deletedBy: req.user.id,
        originalOwner: dossier.user?._id || dossier.user,
        origin: req.headers.referer || 'unknown',
        metadata: {
          titre: dossier.titre,
          numero: dossier.numero,
          categorie: dossier.categorie,
          statut: dossier.statut
        }
      });
      console.log('✅ Dossier ajouté à la corbeille:', dossier._id);
    } catch (trashError) {
      console.error('⚠️ Erreur lors de l\'ajout à la corbeille (continuation de la suppression):', trashError);
      // Continuer la suppression même si l'ajout à la corbeille échoue
    }

    // Logger l'action
    try {
      const Log = require('../models/Log');
      await Log.create({
        action: 'dossier_deleted',
        user: req.user.id,
        userEmail: req.user.email,
        description: `${req.user.email} a supprimé le dossier "${dossier.titre}"`,
        ipAddress: req.ip || req.connection.remoteAddress || req.headers['x-forwarded-for'],
        userAgent: req.get('user-agent'),
        metadata: {
          dossierId: dossier._id.toString(),
          titre: dossier.titre
        }
      });
    } catch (logError) {
      console.error('Erreur lors de l\'enregistrement du log:', logError);
    }

    // Créer une notification pour l'utilisateur du dossier avant suppression
    if (dossier.user) {
      const userId = dossier.user._id ? dossier.user._id.toString() : dossier.user.toString();
      await createNotification(
        userId,
        'dossier_deleted',
        'Dossier supprimé',
        `Votre dossier "${dossier.titre}" a été supprimé par l'administrateur.`,
        `/client/dossiers`,
        { dossierId: dossier._id.toString(), titre: dossier.titre }
      );
    }

    await Dossier.findByIdAndDelete(req.params.id);

    res.json({
      success: true,
      message: 'Dossier supprimé avec succès'
    });
  } catch (error) {
    console.error('Erreur lors de la suppression du dossier:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: error.message
    });
  }
});

// ============================================
// ROUTES DE COLLABORATION
// ============================================

// @route   POST /api/user/dossiers/:id/open
// @desc    Ouvrir un dossier (devenir collaborateur actif)
// @access  Private (Admin/SuperAdmin ou membre de l'équipe)
router.post('/:id/open', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const dossierId = req.params.id;
    const userId = req.user.id;
    const userRole = req.user.role;

    const dossier = await Dossier.findById(dossierId)
      .populate('teamMembers', 'firstName lastName email role')
      .populate('teamLeader', 'firstName lastName email role')
      .populate('activeCollaborators.user', 'firstName lastName email role');

    if (!dossier) {
      return res.status(404).json({
        success: false,
        message: 'Dossier non trouvé'
      });
    }

    // Vérifier si le dossier est clôturé ou annulé
    const statutsFinaux = ['annule', 'decision_favorable', 'decision_defavorable', 'rejet', 'gain_cause'];
    const isDossierClosed = statutsFinaux.includes(dossier.statut);

    // SuperAdmin peut toujours ouvrir même si clôturé
    if (isDossierClosed && userRole !== 'superadmin') {
      return res.status(403).json({
        success: false,
        message: 'Ce dossier est clôturé ou annulé. La collaboration n\'est plus possible.',
        dossierClosed: true
      });
    }

    // Vérifier que l'utilisateur est membre de l'équipe ou superadmin
    const isTeamMember = dossier.teamMembers.some(member => 
      (member._id || member).toString() === userId.toString()
    );
    const isSuperAdmin = userRole === 'superadmin';

    if (!isTeamMember && !isSuperAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Vous devez être membre de l\'équipe pour collaborer sur ce dossier'
      });
    }

    // Vérifier si l'utilisateur est déjà collaborateur actif
    const existingCollaborator = dossier.activeCollaborators.find(collab => 
      (collab.user._id || collab.user).toString() === userId.toString()
    );

    if (existingCollaborator) {
      // Mettre à jour la dernière activité
      existingCollaborator.lastActivity = new Date();
      await dossier.save();
    } else {
      // Ajouter comme collaborateur actif
      dossier.activeCollaborators.push({
        user: userId,
        joinedAt: new Date(),
        lastActivity: new Date()
      });
      await dossier.save();

      // Notifier les autres collaborateurs
      const otherCollaborators = dossier.activeCollaborators
        .filter(collab => (collab.user._id || collab.user).toString() !== userId.toString())
        .map(collab => collab.user._id || collab.user);

      const currentUser = await User.findById(userId);
      const dossierTitre = dossier.titre || `Dossier ${dossier.numero || dossier._id}`;

      for (const collaboratorId of otherCollaborators) {
        await createNotification(
          collaboratorId,
          'dossier_collaborator_active',
          'Collaborateur actif sur le dossier',
          `L'administrateur ${currentUser.firstName} ${currentUser.lastName} est actuellement collaborateur actif sur le dossier "${dossierTitre}".`,
          `/admin/dossiers/${dossier._id}`,
          {
            dossierId: dossier._id.toString(),
            titre: dossierTitre,
            activeCollaboratorId: userId.toString(),
            activeCollaboratorName: `${currentUser.firstName} ${currentUser.lastName}`
          }
        );
      }

      // Notifier aussi les autres membres de l'équipe qui ne sont pas encore collaborateurs actifs
      const teamMemberIds = dossier.teamMembers
        .map(member => (member._id || member).toString())
        .filter(id => id !== userId.toString() && !otherCollaborators.some(collabId => collabId.toString() === id));

      for (const memberId of teamMemberIds) {
        await createNotification(
          memberId,
          'dossier_collaborator_active',
          'Collaborateur actif sur le dossier',
          `L'administrateur ${currentUser.firstName} ${currentUser.lastName} est actuellement collaborateur actif sur le dossier "${dossierTitre}".`,
          `/admin/dossiers/${dossier._id}`,
          {
            dossierId: dossier._id.toString(),
            titre: dossierTitre,
            activeCollaboratorId: userId.toString(),
            activeCollaboratorName: `${currentUser.firstName} ${currentUser.lastName}`
          }
        );
      }

      console.log(`✅ ${currentUser.firstName} ${currentUser.lastName} est maintenant collaborateur actif sur le dossier ${dossier._id}`);
    }

    const updatedDossier = await Dossier.findById(dossierId)
      .populate('teamMembers', 'firstName lastName email role')
      .populate('teamLeader', 'firstName lastName email role')
      .populate('activeCollaborators.user', 'firstName lastName email role');

    res.json({
      success: true,
      message: 'Dossier ouvert avec succès. Vous êtes maintenant collaborateur actif.',
      dossier: updatedDossier,
      isCollaborator: true
    });
  } catch (error) {
    console.error('Erreur lors de l\'ouverture du dossier:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: error.message
    });
  }
});

// @route   POST /api/user/dossiers/:id/close-collaboration
// @desc    Fermer la collaboration (quitter le statut de collaborateur actif)
// @access  Private
router.post('/:id/close-collaboration', protect, authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const dossierId = req.params.id;
    const userId = req.user.id;

    const dossier = await Dossier.findById(dossierId);

    if (!dossier) {
      return res.status(404).json({
        success: false,
        message: 'Dossier non trouvé'
      });
    }

    // Retirer l'utilisateur des collaborateurs actifs
    dossier.activeCollaborators = dossier.activeCollaborators.filter(collab => 
      (collab.user._id || collab.user).toString() !== userId.toString()
    );
    await dossier.save();

    res.json({
      success: true,
      message: 'Collaboration fermée avec succès',
      dossier
    });
  } catch (error) {
    console.error('Erreur lors de la fermeture de la collaboration:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: error.message
    });
  }
});

// @route   GET /api/user/dossiers/:id/collaborators
// @desc    Obtenir la liste des collaborateurs actifs
// @access  Private
router.get('/:id/collaborators', protect, async (req, res) => {
  try {
    const dossierId = req.params.id;

    const dossier = await Dossier.findById(dossierId)
      .populate('activeCollaborators.user', 'firstName lastName email role')
      .populate('teamLeader', 'firstName lastName email role');

    if (!dossier) {
      return res.status(404).json({
        success: false,
        message: 'Dossier non trouvé'
      });
    }

    // Vérifier si le dossier est clôturé
    const statutsFinaux = ['annule', 'decision_favorable', 'decision_defavorable', 'rejet', 'gain_cause'];
    const isDossierClosed = statutsFinaux.includes(dossier.statut);

    res.json({
      success: true,
      collaborators: dossier.activeCollaborators || [],
      teamLeader: dossier.teamLeader || null,
      isDossierClosed,
      message: isDossierClosed ? 'Ce dossier est clôturé. La collaboration n\'est plus active.' : null
    });
  } catch (error) {
    console.error('Erreur lors de la récupération des collaborateurs:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur serveur',
      error: error.message
    });
  }
});

// @route   POST /api/user/dossiers/:id/transmit
// @desc    Transmettre un dossier à un partenaire
// @access  Private (Admin/Superadmin)
router.post('/:id/transmit', authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const { partenaireId, notes, notifyClient } = req.body;

    const nc = notifyClient;
    const notifyClientEffective =
      nc === undefined || nc === null || nc === ''
        ? true
        : !(nc === false || nc === 'false' || nc === 0 || nc === '0');
    
    // Validation des paramètres
    if (!partenaireId) {
      return res.status(400).json({ 
        success: false, 
        message: 'L\'ID du partenaire est requis' 
      });
    }
    
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ 
        success: false, 
        message: 'ID de dossier invalide' 
      });
    }
    
    if (!mongoose.Types.ObjectId.isValid(partenaireId)) {
      return res.status(400).json({ 
        success: false, 
        message: 'ID de partenaire invalide' 
      });
    }
    
    const dossier = await Dossier.findById(req.params.id);
    
    if (!dossier) {
      return res.status(404).json({ 
        success: false, 
        message: 'Dossier non trouvé' 
      });
    }
    
    // Vérifier que le partenaire existe et a le bon rôle
    const partenaire = await User.findById(partenaireId);
    if (!partenaire || partenaire.role !== 'partenaire') {
      return res.status(400).json({ 
        success: false, 
        message: 'Partenaire invalide ou n\'existe pas' 
      });
    }
    
    // Vérifier si déjà transmis
    const alreadyTransmitted = dossier.transmittedTo && dossier.transmittedTo.some(
      t => {
        if (!t.partenaire) return false;
        const partenaireIdInTransmission = t.partenaire._id 
          ? t.partenaire._id.toString() 
          : t.partenaire.toString();
        return partenaireIdInTransmission === partenaireId;
      }
    );
    
    if (alreadyTransmitted) {
      return res.status(400).json({ 
        success: false, 
        message: 'Dossier déjà transmis à ce partenaire' 
      });
    }
    
    // Ajouter la transmission
    if (!dossier.transmittedTo) {
      dossier.transmittedTo = [];
    }
    
    dossier.transmittedTo.push({
      partenaire: partenaireId,
      transmittedBy: req.user.id,
      notes: notes || '',
      status: 'pending',
      clientWasNotified: !!notifyClientEffective
    });
    
    await dossier.save();
    
    // Populate pour la réponse
    await dossier.populate('transmittedTo.partenaire', 'firstName lastName email partenaireInfo');
    await dossier.populate('transmittedTo.transmittedBy', 'firstName lastName email');
    
    // Créer une notification pour le partenaire
    await Notification.create({
      user: partenaireId,
      type: 'dossier_transmitted',
      titre: 'Nouveau dossier transmis',
      message: `Un dossier vous a été transmis : ${dossier.titre || dossier.numero || 'Sans titre'}`,
      lien: `/partenaire/dossiers/${dossier._id}`,
      metadata: {
        dossierId: dossier._id.toString(),
        transmittedBy: req.user.id.toString()
      }
    });
    try {
      if (partenaire.email && String(partenaire.email).trim()) {
        const titre = dossier.titre || dossier.numero || 'Sans titre';
        await sendTransactionalEmail({
          to: partenaire.email,
          toName:
            partenaire.partenaireInfo?.nomOrganisme ||
            `${partenaire.firstName || ''} ${partenaire.lastName || ''}`.trim() ||
            'Partenaire',
          subject: 'Nouveau dossier transmis - Ada Papers',
          htmlContent: `<p>Bonjour,</p><p>Un nouveau dossier vous a été transmis : <strong>${escapeHtml(titre)}</strong>.</p><p>Nous vous invitons à vous connecter à votre espace partenaire afin de consulter les pièces disponibles et donner suite à cette transmission.</p>`,
          textContent: `Bonjour,

Un nouveau dossier vous a été transmis : ${titre}.
Nous vous invitons à vous connecter à votre espace partenaire afin de consulter les pièces disponibles et donner suite à cette transmission.`,
        });
      }
    } catch (mailErr) {
      console.error('⚠️ Email transmission partenaire:', mailErr);
    }
    
    // Notifier le client si le dossier a un titulaire et que l'admin n'a pas désactivé la notification
    if (dossier.user && notifyClientEffective) {
      // S'assurer que dossier.user est un ObjectId (peut être un objet ou un ObjectId)
      const userId = dossier.user._id ? dossier.user._id.toString() : dossier.user.toString();
      
      await Notification.create({
        user: userId,
        type: 'dossier_transmitted',
        titre: 'Dossier transmis à un partenaire',
        message: `Votre dossier ${dossier.numero || dossier._id} a été transmis à ${partenaire.partenaireInfo?.nomOrganisme || partenaire.email || 'un partenaire'}`,
        lien: `/client/dossiers/${dossier._id}`,
        metadata: {
          dossierId: dossier._id.toString(),
          partenaireId: partenaireId.toString ? partenaireId.toString() : String(partenaireId)
        }
      });
      try {
        const clientUser = await User.findById(userId).select('email firstName');
        const pn =
          partenaire.partenaireInfo?.nomOrganisme || partenaire.email || 'un partenaire';
        if (clientUser?.email && String(clientUser.email).trim()) {
          const titre = dossier.titre || dossier.numero || 'Sans titre';
          await sendTransactionalEmail({
            to: clientUser.email,
            toName: clientUser.firstName || '',
            subject: 'Votre dossier a été transmis - Ada Papers',
            htmlContent: `<p>Bonjour,</p><p>Nous vous informons que votre dossier <strong>${escapeHtml(titre)}</strong> a été transmis à <strong>${escapeHtml(pn)}</strong>.</p><p>Cette transmission vise à permettre le traitement de votre demande dans les meilleures conditions.</p>`,
            textContent: `Bonjour,

Nous vous informons que votre dossier ${titre} a été transmis à ${pn}.
Cette transmission vise à permettre le traitement de votre demande dans les meilleures conditions.`,
          });
        }
      } catch (mailErr) {
        console.error('⚠️ Email transmission client:', mailErr);
      }
    }
    
    res.json({ 
      success: true, 
      message: 'Dossier transmis avec succès', 
      dossier 
    });
  } catch (error) {
    console.error('❌ Erreur lors de la transmission du dossier:', error);
    console.error('❌ Stack:', error.stack);
    console.error('❌ Détails:', {
      dossierId: req.params.id,
      partenaireId: req.body?.partenaireId,
      userId: req.user?.id
    });
    res.status(500).json({ 
      success: false, 
      message: 'Erreur serveur lors de la transmission du dossier',
      error: process.env.NODE_ENV === 'development' ? error.message : 'Une erreur est survenue'
    });
  }
});

// @route   DELETE /api/user/dossiers/:id/transmit/:partenaireId
// @desc    Retirer la transmission d'un dossier à un partenaire
// @access  Private (Admin/Superadmin)
router.delete('/:id/transmit/:partenaireId', authorize('admin', 'superadmin'), async (req, res) => {
  try {
    const { id, partenaireId } = req.params;
    const dossier = await Dossier.findById(id);
    
    if (!dossier) {
      return res.status(404).json({ 
        success: false, 
        message: 'Dossier non trouvé' 
      });
    }
    
    if (!dossier.transmittedTo || dossier.transmittedTo.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Aucune transmission trouvée' 
      });
    }
    
    // Retirer la transmission
    dossier.transmittedTo = dossier.transmittedTo.filter((t) => 
      t.partenaire && t.partenaire.toString() !== partenaireId
    );
    
    await dossier.save();
    
    // Notifier le partenaire
    const Notification = require('../models/Notification');
    await Notification.create({
      user: partenaireId,
      type: 'dossier_updated',
      titre: 'Transmission retirée',
      message: `La transmission du dossier ${dossier.numero || dossier._id} vous a été retirée`,
      lien: '/partenaire/dossiers',
      metadata: {
        dossierId: dossier._id.toString()
      }
    });
    
    res.json({ 
      success: true, 
      message: 'Transmission retirée avec succès', 
      dossier 
    });
  } catch (error) {
    console.error('Erreur lors du retrait de la transmission:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Erreur serveur',
      error: error.message 
    });
  }
});

// @route   POST /api/user/dossiers/:id/acknowledge
// @desc    Accuser réception d'un dossier transmis (accept/refuse)
// @access  Private (Partenaire)
router.post('/:id/acknowledge', authorize('partenaire'), async (req, res) => {
  try {
    const { action, notes } = req.body; // action: 'accept' | 'refuse'
    const dossier = await Dossier.findById(req.params.id);
    
    if (!dossier) {
      return res.status(404).json({ 
        success: false, 
        message: 'Dossier non trouvé' 
      });
    }
    
    if (!dossier.transmittedTo || dossier.transmittedTo.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Ce dossier n\'a pas été transmis' 
      });
    }
    
    const transmission = dossier.transmittedTo.find(
      t => t.partenaire && t.partenaire.toString() === req.user.id.toString()
    );
    
    if (!transmission) {
      return res.status(403).json({ 
        success: false, 
        message: 'Dossier non transmis à votre compte' 
      });
    }
    
    if (action !== 'accept' && action !== 'refuse') {
      return res.status(400).json({ 
        success: false, 
        message: 'Action invalide. Utilisez "accept" ou "refuse"' 
      });
    }
    
    transmission.acknowledged = true;
    transmission.acknowledgedAt = new Date();
    transmission.status = action === 'accept' ? 'accepted' : 'refused';
    if (notes) transmission.notes = notes;
    
    await dossier.save();
    
    // Populate pour la réponse
    await dossier.populate('transmittedTo.partenaire', 'firstName lastName email partenaireInfo');
    await dossier.populate('transmittedTo.transmittedBy', 'firstName lastName email');
    
    // Notifier l'admin
    const User = require('../models/User');
    const Notification = require('../models/Notification');
    const admins = await User.find({ 
      role: { $in: ['admin', 'superadmin'] },
      isActive: { $ne: false }
    });
    
    const partenaireName = req.user.partenaireInfo?.nomOrganisme || req.user.email || 'Partenaire';
    
    for (const admin of admins) {
      await Notification.create({
        user: admin._id,
        type: 'dossier_acknowledged',
        titre: `Dossier ${action === 'accept' ? 'accepté' : 'refusé'} par le partenaire`,
        message: `Le partenaire ${partenaireName} a ${action === 'accept' ? 'accepté' : 'refusé'} le dossier ${dossier.numero || dossier._id}`,
        lien: `/admin/dossiers/${dossier._id}`,
        metadata: {
          dossierId: dossier._id.toString(),
          partenaireId: req.user.id.toString(),
          action
        }
      });
    }
    
    // Notifier le client si le dossier a un propriétaire
    if (dossier.user) {
      await Notification.create({
        user: dossier.user,
        type: 'dossier_acknowledged',
        titre: `Dossier ${action === 'accept' ? 'accepté' : 'refusé'}`,
        message: `Le partenaire ${partenaireName} a ${action === 'accept' ? 'accepté' : 'refusé'} votre dossier ${dossier.numero || dossier._id}`,
        lien: `/client/dossiers/${dossier._id}`,
        metadata: {
          dossierId: dossier._id.toString(),
          partenaireId: req.user.id.toString(),
          action
        }
      });
    }
    
    // Si le dossier est accepté, s'assurer que tous les documents sont accessibles
    // (Ils le sont déjà via la logique d'accès, mais on log cette action)
    if (action === 'accept') {
      const Document = require('../models/Document');
      const documents = await Document.find({ dossierId: dossier._id });
      console.log(`✅ Dossier accepté par le partenaire. ${documents.length} document(s) accessibles.`);
      
      // Logger l'action d'acceptation
      try {
        const Log = require('../models/Log');
        await Log.create({
          action: 'dossier_updated',
          user: req.user.id,
          userEmail: req.user.email,
          description: `Partenaire ${req.user.email} a accepté le dossier "${dossier.titre || dossier.numero}"`,
          ipAddress: req.ip || req.connection.remoteAddress || req.headers['x-forwarded-for'],
          userAgent: req.get('user-agent'),
          metadata: {
            dossierId: dossier._id.toString(),
            action: 'accepted_by_partenaire',
            documentsCount: documents.length
          }
        });
      } catch (logError) {
        console.error('Erreur lors de l\'enregistrement du log:', logError);
      }
    }
    
    res.json({ 
      success: true, 
      message: `Dossier ${action === 'accept' ? 'accepté' : 'refusé'}`, 
      dossier 
    });
  } catch (error) {
    console.error('Erreur lors de l\'accusé de réception:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Erreur serveur',
      error: error.message 
    });
  }
});

// @route   POST /api/user/dossiers/:id/discharge
// @desc    Se décharger d'un dossier transmis (Partenaire seulement - annule la transmission sans supprimer le dossier)
// @access  Private (Partenaire)
router.post('/:id/discharge', protect, authorize('partenaire'), async (req, res) => {
  try {
    const { notes } = req.body;
    const dossier = await Dossier.findById(req.params.id);
    
    if (!dossier) {
      return res.status(404).json({ 
        success: false, 
        message: 'Dossier non trouvé' 
      });
    }
    
    if (!dossier.transmittedTo || dossier.transmittedTo.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Ce dossier n\'a pas été transmis' 
      });
    }
    
    // Trouver la transmission pour ce partenaire
    const transmissionIndex = dossier.transmittedTo.findIndex(
      t => t.partenaire && t.partenaire.toString() === req.user.id.toString()
    );
    
    if (transmissionIndex === -1) {
      return res.status(403).json({ 
        success: false, 
        message: 'Ce dossier ne vous a pas été transmis' 
      });
    }
    
    const transmission = dossier.transmittedTo[transmissionIndex];
    
    // Retirer la transmission du tableau
    dossier.transmittedTo.splice(transmissionIndex, 1);
    await dossier.save();
    
    // Populate pour la réponse
    await dossier.populate('transmittedTo.partenaire', 'firstName lastName email partenaireInfo');
    await dossier.populate('transmittedTo.transmittedBy', 'firstName lastName email');
    
    // Notifier les administrateurs
    const User = require('../models/User');
    const Notification = require('../models/Notification');
    const admins = await User.find({ 
      role: { $in: ['admin', 'superadmin'] },
      isActive: { $ne: false }
    });
    
    const partenaireName = req.user.partenaireInfo?.nomOrganisme || req.user.email || 'Partenaire';
    
    for (const admin of admins) {
      await Notification.create({
        user: admin._id,
        type: 'dossier_updated',
        titre: 'Partenaire s\'est déchargé du dossier',
        message: `Le partenaire ${partenaireName} s'est déchargé du dossier ${dossier.numero || dossier._id}${notes ? `. Raison: ${notes}` : ''}`,
        lien: `/admin/dossiers/${dossier._id}`,
        metadata: {
          dossierId: dossier._id.toString(),
          partenaireId: req.user.id.toString(),
          action: 'discharge',
          notes: notes || ''
        }
      });
    }
    
    // Logger l'action
    try {
      const Log = require('../models/Log');
      await Log.create({
        action: 'dossier_discharged',
        user: req.user.id,
        userEmail: req.user.email,
        description: `Partenaire ${req.user.email} s'est déchargé du dossier "${dossier.titre || dossier.numero}"${notes ? `. Raison: ${notes}` : ''}`,
        ipAddress: req.ip || req.connection.remoteAddress || req.headers['x-forwarded-for'],
        userAgent: req.get('user-agent'),
        metadata: {
          dossierId: dossier._id.toString(),
          action: 'discharge',
          notes: notes || ''
        }
      });
    } catch (logError) {
      console.error('Erreur lors de l\'enregistrement du log:', logError);
    }
    
    res.json({ 
      success: true, 
      message: 'Vous vous êtes déchargé du dossier avec succès. Le dossier reste disponible pour les administrateurs.', 
      dossier 
    });
  } catch (error) {
    console.error('Erreur lors de la décharge du dossier:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Erreur serveur',
      error: error.message 
    });
  }
});

// @route   GET /api/user/dossiers/:id/history
// @desc    Récupérer l'historique complet d'un dossier (changements de statut, modifications, etc.)
// @access  Private (Admin, Superadmin, Partenaire avec accès au dossier)
router.get('/:id/history', async (req, res) => {
  try {
    const dossier = await Dossier.findById(req.params.id);
    
    if (!dossier) {
      return res.status(404).json({
        success: false,
        message: 'Dossier non trouvé'
      });
    }
    
    // Vérifier l'accès
    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    const isPartenaire = req.user.role === 'partenaire';
    const isOwner = dossier.user && dossier.user.toString() === req.user.id.toString();
    const isAssigned = dossier.assignedTo && dossier.assignedTo.toString() === req.user.id.toString();
    const isTransmittedToPartenaire = isPartenaire && dossier.transmittedTo && dossier.transmittedTo.some(
      t => {
        if (!t.partenaire) return false;
        const partenaireId = t.partenaire._id ? t.partenaire._id.toString() : t.partenaire.toString();
        return partenaireId === req.user.id.toString();
      }
    );
    
    if (!isAdmin && !isOwner && !isAssigned && !isTransmittedToPartenaire) {
      return res.status(403).json({
        success: false,
        message: 'Accès non autorisé à l\'historique de ce dossier'
      });
    }
    
    // Récupérer tous les logs liés à ce dossier
    const Log = require('../models/Log');
    const logs = await Log.find({
      $or: [
        { 'metadata.dossierId': dossier._id.toString() },
        { description: { $regex: dossier._id.toString(), $options: 'i' } }
      ]
    })
      .populate('user', 'firstName lastName email role profilePhoto')
      .sort({ createdAt: -1 });
    
    // Créer un historique structuré
    const history = [];
    
    // Ajouter la création du dossier
    history.push({
      type: 'creation',
      date: dossier.createdAt,
      user: dossier.createdBy,
      description: 'Dossier créé',
      details: {
        titre: dossier.titre,
        categorie: dossier.categorie,
        type: dossier.type,
        statut: dossier.statut
      }
    });
    
    // Ajouter les logs
    for (const log of logs) {
      let type = 'modification';
      let description = log.description;
      
      if (log.action === 'dossier_created') {
        type = 'creation';
      } else if (log.action === 'dossier_updated') {
        type = 'modification';
        if (log.metadata?.newStatut && log.metadata?.oldStatut) {
          type = 'statut_change';
          description = `Statut changé de "${statutLabelForDossier(dossier, log.metadata.oldStatut)}" à "${statutLabelForDossier(dossier, log.metadata.newStatut)}"`;
        }
      } else if (log.action === 'dossier_deleted') {
        type = 'suppression';
      }
      
      history.push({
        type,
        date: log.createdAt,
        user: log.user,
        description,
        details: log.metadata || {}
      });
    }
    
    // Ajouter les transmissions aux partenaires
    if (dossier.transmittedTo && dossier.transmittedTo.length > 0) {
      for (const transmission of dossier.transmittedTo) {
        await dossier.populate('transmittedTo.partenaire', 'firstName lastName email partenaireInfo');
        await dossier.populate('transmittedTo.transmittedBy', 'firstName lastName email');
        
        const trans = dossier.transmittedTo.find(t => 
          (t.partenaire?._id?.toString() || t.partenaire?.toString()) === 
          (transmission.partenaire?._id?.toString() || transmission.partenaire?.toString())
        );
        
        if (trans) {
          history.push({
            type: 'transmission',
            date: trans.transmittedAt || new Date(),
            user: trans.transmittedBy,
            description: `Dossier transmis à ${trans.partenaire?.partenaireInfo?.nomOrganisme || trans.partenaire?.email || 'partenaire'}`,
            details: {
              partenaire: trans.partenaire,
              status: trans.status,
              acknowledged: trans.acknowledged,
              acknowledgedAt: trans.acknowledgedAt,
              notes: trans.notes
            }
          });
          
          if (trans.acknowledgedAt) {
            history.push({
              type: 'acknowledgment',
              date: trans.acknowledgedAt,
              user: trans.partenaire,
              description: `Dossier ${trans.status === 'accepted' ? 'accepté' : 'refusé'} par le partenaire`,
              details: {
                status: trans.status,
                notes: trans.notes
              }
            });
          }
        }
      }
    }
    
    // Trier par date (plus récent en premier)
    history.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    
    res.json({
      success: true,
      history,
      count: history.length
    });
  } catch (error) {
    console.error('Erreur lors de la récupération de l\'historique:', error);
    res.status(500).json({ 
      success: false, 
      message: 'Erreur serveur',
      error: error.message 
    });
  }
});

module.exports = router;
