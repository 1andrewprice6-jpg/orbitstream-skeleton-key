#!/usr/bin/env bash
set -euo pipefail

echo "🔑 OrbitStream Skeleton Key - GitHub Push Helper"
echo "================================================"
echo ""

# Defaults
default_repo_name="orbitstream-skeleton-key"
default_description="The Six Pillars of Real-Time Collaborative Architecture"

# Helper: detect current git branch (works for new repos too)
detect_branch() {
  if git rev-parse --git-dir > /dev/null 2>&1; then
    # If there are no commits, show current branch name from git symbolic-ref if available
    if git rev-parse --verify HEAD >/dev/null 2>&1; then
      git rev-parse --abbrev-ref HEAD
    else
      # New repo/no commits: try to read symbolic-ref or fallback to main
      if git symbolic-ref --quiet HEAD >/dev/null 2>&1; then
        git symbolic-ref --short HEAD
      else
        echo "main"
      fi
    fi
  else
    echo ""
  fi
}

# Ensure we're in a git repo
if ! git rev-parse --git-dir > /dev/null 2>&1; then
  echo "❌ Not a git repository. Initialize one first:"
  echo "   git init"
  echo "   git add ."
  echo "   git commit -m \"Initial commit\""
  exit 1
fi

current_branch="$(detect_branch)"
if [ -z "$current_branch" ]; then
  current_branch="main"
fi

# Check for uncommitted changes
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "⚠️ You have uncommitted changes."
  read -p "Would you like to add & commit them now? [y/N]: " commit_choice
  if [[ "$commit_choice" =~ ^[Yy]$ ]]; then
    read -p "Commit message: " commit_msg
    git add -A
    git commit -m "${commit_msg:-chore: save changes before pushing to GitHub}"
    echo "✅ Changes committed."
  else
    echo "Proceeding without committing changes."
  fi
fi

# Repo name & description
read -p "Repository name [$default_repo_name]: " repo_name
repo_name="${repo_name:-$default_repo_name}"
read -p "Description [$default_description]: " repo_desc
repo_desc="${repo_desc:-$default_description}"

# Visibility
echo ""
echo "Choose an option:"
echo "1. Create PUBLIC repository (recommended for open source)"
echo "2. Create PRIVATE repository"
echo ""
read -p "Enter choice (1 or 2) [1]: " choice
choice="${choice:-1}"

visibility="public"
if [ "$choice" = "2" ]; then
  visibility="private"
elif [ "$choice" != "1" ]; then
  echo "Invalid choice. Exiting."
  exit 1
fi

# Check gh CLI
if command -v gh &> /dev/null; then
  echo ""
  echo "✅ GitHub CLI detected!"
  echo ""

  # Check gh auth
  if ! gh auth status &> /dev/null; then
    echo "⚠️ You are not authenticated with GitHub CLI. Run: gh auth login"
    read -p "Continue and attempt to create repo anyway? [y/N]: " cont
    if [[ ! "$cont" =~ ^[Yy]$ ]]; then
      echo "Aborting."
      exit 1
    fi
  fi

  # If remote origin already exists, warn and offer to overwrite
  if git remote get-url origin &> /dev/null; then
    echo "⚠️ A remote named 'origin' already exists: $(git remote get-url origin)"
    read -p "Replace it with the new GitHub repo remote? [y/N]: " replace_remote
    if [[ ! "$replace_remote" =~ ^[Yy]$ ]]; then
      echo "Keeping existing remote. Aborting repo creation to avoid confusion."
      exit 1
    else
      git remote remove origin
    fi
  fi

  # Create and push (use --confirm to avoid interactive prompts)
  echo "Creating ${visibility} repository '${repo_name}' on GitHub..."
  if [ "$visibility" = "public" ]; then
    gh repo create "$repo_name" --public --source=. --push --description "$repo_desc" --confirm
  else
    gh repo create "$repo_name" --private --source=. --push --description "$repo_desc" --confirm
  fi

  echo ""
  echo "✅ Done! Your repository is live at:"
  gh repo view --web

else
  echo "❌ GitHub CLI not found."
  echo ""
  echo "📋 Manual Setup Required:"
  echo ""
  echo "1. Go to: https://github.com/new"
  echo "2. Repository name: $repo_name"
  echo "3. Description: $repo_desc"
  echo "4. Choose $(echo $visibility | tr '[:lower:]' '[:upper:]')"
  echo "5. DO NOT initialize with README (if you already have files)"
  echo "6. Click 'Create repository'"
  echo ""
  echo "7. Then run these commands (replace YOUR_GITHUB_URL):"
  echo ""
  echo "   git remote add origin YOUR_GITHUB_URL"
  echo "   git push -u origin $current_branch"
  echo ""
  echo "Tip: authenticate with the GitHub CLI for a smoother workflow: gh auth login"
fi
