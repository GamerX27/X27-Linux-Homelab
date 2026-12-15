package auth

import (
	"errors"
	"fmt"

	"github.com/msteinert/pam/v2"
)

// PAM authenticates against /etc/pam.d/dashboard (password-auth, like sshd), which
// also runs the account checks: expired or locked accounts are refused.
func PAM(username, password string) error {
	if username == "" || password == "" {
		return ErrDenied
	}
	tx, err := pam.StartFunc("dashboard", username, func(s pam.Style, msg string) (string, error) {
		switch s {
		case pam.PromptEchoOff, pam.PromptEchoOn:
			return password, nil
		case pam.ErrorMsg, pam.TextInfo:
			return "", nil
		}
		return "", errors.New("unsupported PAM conversation")
	})
	if err != nil {
		return err
	}
	defer tx.End()
	if err := tx.Authenticate(pam.DisallowNullAuthtok); err != nil {
		return fmt.Errorf("password check: %w", err)
	}
	if err := tx.AcctMgmt(pam.DisallowNullAuthtok); err != nil {
		return fmt.Errorf("account check (expired or locked?): %w", err)
	}
	return nil
}
