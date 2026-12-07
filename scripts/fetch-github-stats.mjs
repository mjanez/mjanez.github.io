import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = resolve(__dirname, '../data/github_stats.json');

const username = process.env.GH_USERNAME || 'mjanez';
const token = process.env.GH_STATS_TOKEN || process.env.GITHUB_TOKEN;

/**
 * Exact ranking algorithm from anuraghazra/github-readme-stats (src/calculateRank.js)
 */
function calculateRank({ allCommits = false, commits, prs, issues, reviews, stars, followers }) {
  const COMMITS_MEDIAN = allCommits ? 1000 : 250;
  const COMMITS_WEIGHT = 2;
  const PRS_MEDIAN = 50;
  const PRS_WEIGHT = 3;
  const ISSUES_MEDIAN = 25;
  const ISSUES_WEIGHT = 1;
  const REVIEWS_MEDIAN = 2;
  const REVIEWS_WEIGHT = 1;
  const STARS_MEDIAN = 50;
  const STARS_WEIGHT = 4;
  const FOLLOWERS_MEDIAN = 10;
  const FOLLOWERS_WEIGHT = 1;

  const TOTAL_WEIGHT =
    COMMITS_WEIGHT +
    PRS_WEIGHT +
    ISSUES_WEIGHT +
    REVIEWS_WEIGHT +
    STARS_WEIGHT +
    FOLLOWERS_WEIGHT;

  const THRESHOLDS = [1, 12.5, 25, 37.5, 50, 62.5, 75, 87.5, 100];
  const LEVELS = ['S', 'A+', 'A', 'A-', 'B+', 'B', 'B-', 'C+', 'C'];

  const expCdf = (x) => 1 - Math.pow(2, -x);
  const logNormalCdf = (x) => x / (1 + x);

  const rank =
    1 -
    (COMMITS_WEIGHT * expCdf(commits / COMMITS_MEDIAN) +
      PRS_WEIGHT * expCdf(prs / PRS_MEDIAN) +
      ISSUES_WEIGHT * expCdf(issues / ISSUES_MEDIAN) +
      REVIEWS_WEIGHT * expCdf(reviews / REVIEWS_MEDIAN) +
      STARS_WEIGHT * logNormalCdf(stars / STARS_MEDIAN) +
      FOLLOWERS_WEIGHT * logNormalCdf(followers / FOLLOWERS_MEDIAN)) /
      TOTAL_WEIGHT;

  const percentile = Number((rank * 100).toFixed(2));
  const level = LEVELS[THRESHOLDS.findIndex((t) => rank * 100 <= t)] || 'C';

  return { level, percentile };
}

const QUERY = `
  query userInfo($login: String!, $after: String) {
    user(login: $login) {
      name
      login
      contributionsCollection {
        totalCommitContributions
        restrictedContributionsCount
        totalPullRequestReviewContributions
      }
      repositoriesContributedTo(
        first: 1
        contributionTypes: [COMMIT, ISSUE, PULL_REQUEST, REPOSITORY]
      ) {
        totalCount
      }
      pullRequests(first: 1) {
        totalCount
      }
      mergedPullRequests: pullRequests(states: MERGED) {
        totalCount
      }
      openIssues: issues(states: OPEN) {
        totalCount
      }
      closedIssues: issues(states: CLOSED) {
        totalCount
      }
      followers {
        totalCount
      }
      repositories(
        first: 100
        ownerAffiliations: OWNER
        orderBy: { direction: DESC, field: STARGAZERS }
        after: $after
      ) {
        nodes {
          stargazers {
            totalCount
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
`;

async function graphqlRequest(variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'mjanez-portfolio-stats-fetcher',
    },
    body: JSON.stringify({ query: QUERY, variables }),
  });

  if (!res.ok) {
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${await res.text()}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e.message).join('; ')}`);
  }
  return json.data?.user;
}

async function main() {
  if (!token) {
    if (existsSync(OUTPUT_PATH)) {
      console.log('[fetch-github-stats] No GH_STATS_TOKEN/GITHUB_TOKEN set; keeping existing data/github_stats.json.');
      return;
    }
    throw new Error('GH_STATS_TOKEN or GITHUB_TOKEN is required when data/github_stats.json does not exist.');
  }

  try {
    let after = null;
    let firstPageUser = null;
    let totalStars = 0;

    while (true) {
      const user = await graphqlRequest({ login: username, after });
      if (!user) throw new Error(`User "${username}" not found.`);
      if (!firstPageUser) firstPageUser = user;

      for (const repo of user.repositories?.nodes || []) {
        totalStars += repo?.stargazers?.totalCount || 0;
      }

      if (!user.repositories?.pageInfo?.hasNextPage) break;
      after = user.repositories.pageInfo.endCursor;
    }

    const cc = firstPageUser.contributionsCollection;
    const commits = (cc.totalCommitContributions || 0) + (cc.restrictedContributionsCount || 0);
    const reviews = cc.totalPullRequestReviewContributions || 0;
    const prs = firstPageUser.pullRequests?.totalCount || 0;
    const mergedPrs = firstPageUser.mergedPullRequests?.totalCount || 0;
    const prsMergedPercentage = prs > 0 ? Number(((mergedPrs / prs) * 100).toFixed(2)) : 0;
    const issues = (firstPageUser.openIssues?.totalCount || 0) + (firstPageUser.closedIssues?.totalCount || 0);
    const contributedTo = firstPageUser.repositoriesContributedTo?.totalCount || 0;
    const followers = firstPageUser.followers?.totalCount || 0;

    const rank = calculateRank({
      allCommits: false,
      commits,
      prs,
      issues,
      reviews,
      stars: totalStars,
      followers,
    });

    const stats = {
      year: new Date().getUTCFullYear(),
      updatedAt: new Date().toISOString(),
      commits,
      prs,
      mergedPrs,
      prsMergedPercentage,
      issues,
      contributedTo,
      stars: totalStars,
      rank,
    };

    mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
    writeFileSync(OUTPUT_PATH, JSON.stringify(stats, null, 2) + '\n', 'utf8');
    console.log(`[fetch-github-stats] Updated data/github_stats.json (${rank.level}, ${commits} commits, ${prs} PRs).`);
  } catch (err) {
    if (existsSync(OUTPUT_PATH)) {
      console.warn(`[fetch-github-stats] Warning: ${err.message}. Keeping existing data/github_stats.json.`);
      return;
    }
    throw err;
  }
}

main();
