;;; make.el --- What Emacs writes for each edit of src/shared/org-edit.ts  -*- lexical-binding: t; -*-

;; Makes NAME.emacs.org from NAME.org in the folder that it runs in: Emacs
;; applies one edit to each heading whose title holds "Target", with org's
;; defaults and Robert's `org-log-done'.  README.org says how to run it.

(require 'org)
(setq org-log-done 'time
      make-backup-files nil)

;; The time of every CLOSED date: Saturday, 2026-12-05 17:40.
(advice-add 'org-current-effective-time :override
            (lambda () (encode-time '(0 40 17 5 12 2026 nil -1 nil))))

(defun make (from to edit)
  "Write the file TO: the file FROM after EDIT ran on each Target heading."
  (with-temp-buffer
    (insert-file-contents (concat from ".org"))
    (org-mode)
    (goto-char (point-min))
    (while (re-search-forward "^\\*+ .*Target" nil t)
      (save-excursion (funcall edit))
      (end-of-line))
    (write-region nil nil (concat to ".emacs.org"))))

(make "done" "done" (lambda () (org-todo "DONE")))
(make "reopen" "reopen" (lambda () (org-todo "TODO")))
(make "tags" "tags" (lambda () (org-set-tags '("replay" "flaky"))))
(make "untag" "untag" (lambda () (org-set-tags nil)))
(make "property" "property"
      (lambda ()
        (org-entry-put nil "ID" "target-k7m2x")
        (org-entry-put nil "AMA_FROM" "reply at 14:12 · glaze tests")))
(make "demote" "demote" #'org-demote-subtree)
(make "demote.emacs" "promote" #'org-promote-subtree)
(make "schedule" "schedule" (lambda () (org-schedule nil "2026-12-12")))
(make "schedule" "deadline" (lambda () (org-deadline nil "2026-12-12 10:30")))
(make "schedule.emacs" "unschedule" (lambda () (org-schedule '(4))))
(make "done" "right" #'org-shiftright)
(make "done" "left" #'org-shiftleft)
;; As after another key: org-priority-up starts at the default, B.
(make "done" "priority-up"
      (lambda ()
        (setq last-command 'other this-command 'org-priority-up)
        (org-priority-up)))
(make "priority-up.emacs" "priority-down"
      (lambda ()
        (setq last-command 'other this-command 'org-priority-down)
        (org-priority-down)
        (org-priority-down)))
