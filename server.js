// server.js
const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

app.use(express.static(path.join(__dirname, 'public')));

// Game constants
const CHARACTERS = {
  'Duke': {
    color: '#2E5C8A',
    ability: 'Tax - Collect 3 coins',
    block: 'Foreign Aid',
    emoji: '👑',
    description: 'Collects taxes. Blocks Foreign Aid.'
  },
  'Assassin': {
    color: '#8B0000',
    ability: 'Assassinate - Eliminate target (3 coins)',
    block: 'None',
    emoji: '🗡️',
    description: 'Assassinates for 3 coins. Blocked by Contessa.'
  },
  'Contessa': {
    color: '#9932CC',
    ability: 'Block Assassination',
    block: 'Assassination',
    emoji: '👸',
    description: 'Blocks assassinations. No action.'
  },
  'Captain': {
    color: '#FF6347',
    ability: 'Steal - Take 2 coins',
    block: 'Stealing',
    emoji: '⚓',
    description: 'Steals 2 coins. Blocks steals.'
  },
  'Ambassador': {
    color: '#FFD700',
    ability: 'Exchange - Draw 2 cards',
    block: 'Stealing',
    emoji: '🕊️',
    description: 'Exchanges cards. Blocks steals.'
  }
};

const ACTIONS = {
  'income': { coins: 1, needsTarget: false, blockable: false, challengeable: false, claimRoles: [] },
  'foreign_aid': { coins: 2, needsTarget: false, blockable: true, challengeable: false, claimRoles: [], blockedBy: ['Duke'] },
  'coup': { coins: -7, needsTarget: true, blockable: false, challengeable: false, claimRoles: [] },
  'tax': { coins: 3, needsTarget: false, blockable: false, challengeable: true, claimRoles: ['Duke'] },
  'assassinate': { coins: -3, needsTarget: true, blockable: true, challengeable: true, claimRoles: ['Assassin'], blockedBy: ['Contessa'] },
  'steal': { coins: 2, needsTarget: true, blockable: true, challengeable: true, claimRoles: ['Captain'], blockedBy: ['Captain', 'Ambassador'] },
  'exchange': { coins: 0, needsTarget: false, blockable: false, challengeable: true, claimRoles: ['Ambassador'] }
};

const STARTING_COINS = 2;
const MAX_PLAYERS = 6;
const CHALLENGE_TIMEOUT = 10000; // 10 seconds
const BLOCK_TIMEOUT = 10000; // 10 seconds

// Generate 4-character room code
function generateRoomCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

class CoupGame {
  constructor(gameId) {
    this.gameId = gameId;
    this.players = [];
    this.currentPlayerIndex = 0;
    this.gamePhase = 'lobby'; // lobby, playing, waiting_for_challenge, waiting_for_block, game_over
    this.deck = [];
    this.discardPile = [];
    this.history = [];
    
    // Current action state
    this.currentAction = null;
    this.currentActionPlayer = null;
    this.currentActionTarget = null;
    this.currentActionName = null;
    this.blockingPlayer = null;
    this.blockingPlayerRole = null;
    this.actionTimeout = null;
    this.exchangeData = null;
  }

  addPlayer(playerId, name) {
    if (this.players.length >= MAX_PLAYERS) return false;
    if (this.players.find(p => p.id === playerId)) return false;
    
    this.players.push({
      id: playerId,
      name: name,
      coins: STARTING_COINS,
      roles: [],
      alive: true,
      lastAction: null
    });
    return true;
  }

  removePlayer(playerId) {
    this.players = this.players.filter(p => p.id !== playerId);
  }

  startGame() {
    if (this.players.length < 2) return false;
    
    this.gamePhase = 'playing';
    this.deck = this.createDeck();
    
    // Deal 2 roles to each player
    for (let player of this.players) {
      player.roles = [this.deck.pop(), this.deck.pop()];
      player.alive = true;
      player.coins = STARTING_COINS;
    }
    
    this.currentPlayerIndex = 0;
    return true;
  }

  createDeck() {
    const roles = Object.keys(CHARACTERS);
    const deck = [];
    for (let role of roles) {
      deck.push(role, role, role); // 3 of each role
    }
    return this.shuffleDeck(deck);
  }

  shuffleDeck(deck) {
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
  }

  getCurrentPlayer() {
    return this.players[this.currentPlayerIndex];
  }

  getAlivePlayers() {
    return this.players.filter(p => p.alive);
  }

  isGameOver() {
    return this.getAlivePlayers().length === 1;
  }

  hasRole(playerId, role) {
    const player = this.players.find(p => p.id === playerId);
    if (!player) return false;
    return player.roles.includes(role);
  }

  // Remove a role from player
  loseRole(playerId, roleToLose = null) {
    const player = this.players.find(p => p.id === playerId);
    if (!player || player.roles.length === 0) return null;

    let lostRole;
    if (roleToLose && player.roles.includes(roleToLose)) {
      const index = player.roles.indexOf(roleToLose);
      lostRole = player.roles.splice(index, 1)[0];
    } else {
      lostRole = player.roles.pop();
    }
    
    this.discardPile.push(lostRole);

    if (player.roles.length === 0) {
      player.alive = false;
    }

    return lostRole;
  }

  // Reveal and replace role (for successful claims)
  revealAndReplaceRole(playerId, role) {
    const player = this.players.find(p => p.id === playerId);
    if (!player) return false;

    const roleIndex = player.roles.indexOf(role);
    if (roleIndex === -1) return false;

    // Remove the revealed role
    player.roles.splice(roleIndex, 1);
    
    // Add it back to deck
    this.deck.push(role);
    this.deck = this.shuffleDeck(this.deck);
    
    // Draw a new role
    if (this.deck.length > 0) {
      player.roles.push(this.deck.pop());
    }

    return true;
  }

  // Exchange ambassador action
  exchangeRoles(playerId, keptRoles) {
    const player = this.players.find(p => p.id === playerId);
    if (!player || !this.exchangeData) return false;

    // Validate kept roles
    if (!Array.isArray(keptRoles) || keptRoles.length !== player.roles.length) {
      return false;
    }

    const allCards = this.exchangeData.allCards;
    
    // Check if kept roles are valid
    for (let role of keptRoles) {
      if (!allCards.includes(role)) {
        return false;
      }
    }

    // Return unchosen cards to deck
    const returnedCards = allCards.filter(card => !keptRoles.includes(card));
    this.deck.push(...returnedCards);
    this.deck = this.shuffleDeck(this.deck);

    // Set player's new roles
    player.roles = [...keptRoles];
    
    this.exchangeData = null;
    return true;
  }

  executeAction(playerId, actionName, targetId) {
    const player = this.players.find(p => p.id === playerId);
    if (!player || this.getCurrentPlayer().id !== playerId) {
      return { success: false, message: 'Not your turn!' };
    }

    if (!player.alive) {
      return { success: false, message: 'You are eliminated!' };
    }

    if (player.coins >= 10 && actionName !== 'coup') {
      return { success: false, message: 'You must coup with 10+ coins!' };
    }

    const action = ACTIONS[actionName];
    if (!action) {
      return { success: false, message: 'Invalid action!' };
    }

    // Validate target if needed
    if (action.needsTarget && !targetId) {
      return { success: false, message: 'This action requires a target!' };
    }

    if (action.needsTarget) {
      const target = this.players.find(p => p.id === targetId);
      if (!target || !target.alive) {
        return { success: false, message: 'Invalid target!' };
      }
    }

    // Check coin requirements
    if (actionName === 'coup' && player.coins < 7) {
      return { success: false, message: 'Need 7 coins to coup!' };
    }

    if (actionName === 'assassinate' && player.coins < 3) {
      return { success: false, message: 'Need 3 coins to assassinate!' };
    }

    // Deduct coins for actions that cost coins
    if (action.coins < 0) {
      player.coins += action.coins; // Negative value = deduction
    }

    // Set current action
    this.currentActionPlayer = playerId;
    this.currentActionTarget = targetId;
    this.currentActionName = actionName;
    this.currentAction = action;
    this.gamePhase = action.challengeable || action.blockable ? 'waiting_for_challenge' : 'playing';

    const result = {
      success: true,
      action: actionName,
      actor: player.name,
      actorId: playerId,
      targetId: targetId,
      targetName: targetId ? this.players.find(p => p.id === targetId)?.name : null,
      message: this.getActionMessage(actionName, player.name, targetId),
      requiresBlock: action.blockable,
      blockable: action.blockable,
      challengeable: action.challengeable
    };

    return result;
  }

  getActionMessage(actionName, actorName, targetId) {
    const targetName = targetId ? this.players.find(p => p.id === targetId)?.name : '';
    
    switch(actionName) {
      case 'income':
        return `${actorName} takes Income (+1 coin)`;
      case 'foreign_aid':
        return `${actorName} takes Foreign Aid (+2 coins)`;
      case 'coup':
        return `${actorName} coups ${targetName}!`;
      case 'tax':
        return `${actorName} claims Duke and takes Tax (+3 coins)`;
      case 'assassinate':
        return `${actorName} claims Assassin and assassinates ${targetName}!`;
      case 'steal':
        return `${actorName} claims Captain and steals from ${targetName}!`;
      case 'exchange':
        return `${actorName} claims Ambassador and exchanges cards`;
      default:
        return `${actorName} performs ${actionName}`;
    }
  }

  // Handle challenge
  challengeAction(challengerId, claimerId) {
    const challenger = this.players.find(p => p.id === challengerId);
    const claimer = this.players.find(p => p.id === claimerId);

    if (!challenger || !claimer) {
      return { success: false, message: 'Player not found!' };
    }

    if (!challenger.alive) {
      return { success: false, message: 'You are eliminated!' };
    }

    const actionName = this.currentActionName;
    const action = ACTIONS[actionName];
    
    if (!action.challengeable) {
      return { success: false, message: 'This action cannot be challenged!' };
    }

    const claimRoles = action.claimRoles;

    // Check if claimer actually has one of the claimed roles
    const hasRole = claimRoles.some(role => claimer.roles.includes(role));
    const claimedRole = claimRoles.find(role => claimer.roles.includes(role));

    let result = {
      success: true,
      claimer: claimer.name,
      challenger: challenger.name,
      actionName: actionName,
      hasRole: hasRole,
      claimedRole: claimedRole,
      message: '',
      lostRole: null,
      loser: null,
      winner: null
    };

    if (hasRole) {
      // Claimer had the role - challenger loses
      const lostRole = this.loseRole(challengerId);
      result.lostRole = lostRole;
      result.loser = challenger.name;
      result.winner = claimer.name;
      result.message = `${challenger.name} challenged ${claimer.name}, but ${claimer.name} revealed ${claimedRole}! ${challenger.name} loses ${lostRole}!`;
      
      // Claimer shuffles revealed role back and draws new one
      this.revealAndReplaceRole(claimerId, claimedRole);
      
      // Action continues
      this.gamePhase = 'playing';
    } else {
      // Claimer didn't have role - claimer loses
      const lostRole = this.loseRole(claimerId);
      result.lostRole = lostRole;
      result.loser = claimer.name;
      result.winner = challenger.name;
      result.message = `${challenger.name} challenged ${claimer.name}! ${claimer.name} didn't have ${claimRoles.join(' or ')}! ${claimer.name} loses ${lostRole}!`;
      
      // Action fails
      this.resetAction();
      this.nextTurn();
    }

    this.addHistory('challenge', result.message);
    return result;
  }

  // Handle block
  blockAction(blockerId, blockerRole) {
    const blocker = this.players.find(p => p.id === blockerId);
    if (!blocker || !blocker.alive) {
      return { success: false, message: 'Invalid blocker!' };
    }

    const action = ACTIONS[this.currentActionName];
    if (!action.blockable) {
      return { success: false, message: 'This action cannot be blocked!' };
    }

    // Determine which role is being claimed for the block
    let claimedRole = blockerRole;
    if (!claimedRole && action.blockedBy) {
      claimedRole = action.blockedBy[0]; // Use first valid blocking role
    }

    this.blockingPlayer = blockerId;
    this.blockingPlayerRole = claimedRole;
    this.gamePhase = 'waiting_for_challenge';

    const result = {
      success: true,
      blocker: blocker.name,
      blockerId: blockerId,
      action: this.currentActionName,
      claimedRole: claimedRole,
      message: `${blocker.name} claims ${claimedRole} and blocks ${this.currentActionName}!`
    };

    this.addHistory('block', result.message);
    return result;
  }

  // Challenge a block
  challengeBlock(challengerId) {
    const challenger = this.players.find(p => p.id === challengerId);
    const blocker = this.players.find(p => p.id === this.blockingPlayer);

    if (!challenger || !blocker) {
      return { success: false, message: 'Player not found!' };
    }

    if (!challenger.alive) {
      return { success: false, message: 'You are eliminated!' };
    }

    const hasRole = blocker.roles.includes(this.blockingPlayerRole);

    let result = {
      success: true,
      challenger: challenger.name,
      blocker: blocker.name,
      claimedRole: this.blockingPlayerRole,
      hasRole: hasRole,
      message: '',
      lostRole: null,
      loser: null,
      winner: null
    };

    if (hasRole) {
      // Blocker had the role - challenger loses
      const lostRole = this.loseRole(challengerId);
      result.lostRole = lostRole;
      result.loser = challenger.name;
      result.winner = blocker.name;
      result.message = `${challenger.name} challenged ${blocker.name}, but ${blocker.name} revealed ${this.blockingPlayerRole}! ${challenger.name} loses ${lostRole}!`;
      
      // Blocker shuffles and draws new
      this.revealAndReplaceRole(this.blockingPlayer, this.blockingPlayerRole);
      
      // Block succeeds
      this.resetAction();
      this.nextTurn();
    } else {
      // Blocker didn't have role - blocker loses
      const lostRole = this.loseRole(this.blockingPlayer);
      result.lostRole = lostRole;
      result.loser = blocker.name;
      result.winner = challenger.name;
      result.message = `${challenger.name} challenged ${blocker.name}! ${blocker.name} didn't have ${this.blockingPlayerRole}! ${blocker.name} loses ${lostRole}!`;
      
      // Block fails, action continues
      this.blockingPlayer = null;
      this.blockingPlayerRole = null;
      this.gamePhase = 'playing';
    }

    this.addHistory('challenge', result.message);
    return result;
  }

  // Accept block without challenge
  acceptBlock() {
    this.resetAction();
    this.nextTurn();
    return { success: true, message: 'Block accepted' };
  }

  // Continue action after no block/challenge
  continueAction() {
    const player = this.players.find(p => p.id === this.currentActionPlayer);
    if (!player) return null;

    const targetPlayer = this.currentActionTarget ? this.players.find(p => p.id === this.currentActionTarget) : null;
    const actionName = this.currentActionName;
    const action = ACTIONS[actionName];

    let result = {
      success: true,
      message: '',
      coinsChanged: {}
    };

    switch(actionName) {
      case 'income':
        player.coins += 1;
        result.message = `${player.name} collects 1 coin`;
        result.coinsChanged[player.id] = player.coins;
        break;

      case 'foreign_aid':
        player.coins += 2;
        result.message = `${player.name} collects 2 coins from Foreign Aid`;
        result.coinsChanged[player.id] = player.coins;
        break;

      case 'tax':
        player.coins += 3;
        result.message = `${player.name} collects 3 coins from Tax`;
        result.coinsChanged[player.id] = player.coins;
        break;

      case 'assassinate':
        if (targetPlayer && targetPlayer.alive) {
          const lostRole = this.loseRole(targetPlayer.id);
          result.message = `${targetPlayer.name} is assassinated and loses ${lostRole}!`;
        }
        break;

      case 'steal':
        if (targetPlayer && targetPlayer.alive) {
          const stealAmount = Math.min(2, targetPlayer.coins);
          player.coins += stealAmount;
          targetPlayer.coins -= stealAmount;
          result.message = `${player.name} steals ${stealAmount} coins from ${targetPlayer.name}`;
          result.coinsChanged[player.id] = player.coins;
          result.coinsChanged[targetPlayer.id] = targetPlayer.coins;
        }
        break;

      case 'exchange':
        // Draw 2 cards
        const drawn = [];
        for (let i = 0; i < 2; i++) {
          if (this.deck.length === 0) {
            this.deck = this.shuffleDeck([...this.discardPile]);
            this.discardPile = [];
          }
          if (this.deck.length > 0) {
            drawn.push(this.deck.pop());
          }
        }
        
        const allCards = [...player.roles, ...drawn];
        this.exchangeData = { playerId: player.id, drawn, allCards };
        
        result.message = `${player.name} draws 2 cards for exchange`;
        result.exchangeRequired = true;
        result.exchangeCards = allCards;
        break;

      case 'coup':
        if (targetPlayer && targetPlayer.alive) {
          const lostRole = this.loseRole(targetPlayer.id);
          result.message = `${targetPlayer.name} is couped and loses ${lostRole}!`;
        }
        break;
    }

    this.addHistory('result', result.message);
    
    if (actionName !== 'exchange') {
      this.resetAction();
      this.nextTurn();
    }

    return result;
  }

  resetAction() {
    this.currentAction = null;
    this.currentActionPlayer = null;
    this.currentActionTarget = null;
    this.currentActionName = null;
    this.blockingPlayer = null;
    this.blockingPlayerRole = null;
    this.gamePhase = 'playing';
    
    if (this.actionTimeout) {
      clearTimeout(this.actionTimeout);
      this.actionTimeout = null;
    }
  }

  nextTurn() {
    let nextIndex = (this.currentPlayerIndex + 1) % this.players.length;
    let iterations = 0;
    
    while (!this.players[nextIndex].alive && iterations < this.players.length) {
      nextIndex = (nextIndex + 1) % this.players.length;
      iterations++;
    }
    
    this.currentPlayerIndex = nextIndex;
    this.resetAction();
  }

  addHistory(type, message) {
    this.history.push({
      type: type,
      message: message,
      timestamp: new Date().toLocaleTimeString()
    });
  }

  getGameState(playerId) {
    const currentPlayer = this.getCurrentPlayer();
    
    return {
      gameId: this.gameId,
      gamePhase: this.gamePhase,
      players: this.players.map(p => ({
        id: p.id,
        name: p.name,
        coins: p.coins,
        roleCount: p.roles.length,
        alive: p.alive,
        roles: p.id === playerId ? p.roles : Array(p.roles.length).fill('?')
      })),
      currentPlayer: currentPlayer.name,
      currentPlayerId: currentPlayer.id,
      currentAction: this.currentActionName,
      currentActionPlayer: this.currentActionPlayer,
      currentActionTarget: this.currentActionTarget,
      blockingPlayer: this.blockingPlayer,
      characters: CHARACTERS,
      history: this.history.slice(-10)
    };
  }
}

const games = new Map();
const players = new Map();

console.log('\n🎭 COUP Server Starting...\n');

io.on('connection', (socket) => {
  console.log(`✅ Player connected: ${socket.id}`);

  socket.on('create_game', (playerName) => {
    try {
      const gameId = generateRoomCode();
      const game = new CoupGame(gameId);
      game.addPlayer(socket.id, playerName);
      
      games.set(gameId, game);
      players.set(socket.id, { name: playerName, gameId: gameId });

      socket.join(gameId);
      
      console.log(`🎮 Game created: ${gameId} by ${playerName}`);
      socket.emit('game_created', { 
        gameId,
        gamePhase: 'lobby',
        players: game.players.map(p => ({ id: p.id, name: p.name }))
      });
      
      io.to(gameId).emit('lobby_update', {
        players: game.players.map(p => ({ id: p.id, name: p.name })),
        gameId: gameId,
        gamePhase: 'lobby'
      });
    } catch (error) {
      console.error('Error creating game:', error);
      socket.emit('error', 'Failed to create game');
    }
  });

  socket.on('join_game', (gameId, playerName) => {
    try {
      const normalizedGameId = gameId.trim().toUpperCase();
      
      console.log(`🔍 ${playerName} joining game: ${normalizedGameId}`);

      const game = games.get(normalizedGameId);
      
      if (!game) {
        console.log(`❌ Game not found: ${normalizedGameId}`);
        socket.emit('error', `Game "${normalizedGameId}" not found!`);
        return;
      }

      if (game.gamePhase !== 'lobby') {
        console.log(`❌ Game already started: ${normalizedGameId}`);
        socket.emit('error', 'Game has already started!');
        return;
      }

      if (!game.addPlayer(socket.id, playerName)) {
        console.log(`❌ Game is full: ${normalizedGameId}`);
        socket.emit('error', 'Game is full!');
        return;
      }

      players.set(socket.id, { name: playerName, gameId: normalizedGameId });
      socket.join(normalizedGameId);
      
      console.log(`✅ ${playerName} joined game ${normalizedGameId}`);
      
      io.to(normalizedGameId).emit('lobby_update', {
        players: game.players.map(p => ({ id: p.id, name: p.name })),
        gameId: normalizedGameId,
        gamePhase: 'lobby'
      });

      socket.emit('join_success', {
        gameId: normalizedGameId,
        players: game.players.map(p => ({ id: p.id, name: p.name }))
      });

    } catch (error) {
      console.error('Error joining game:', error);
      socket.emit('error', 'Failed to join game');
    }
  });

  socket.on('start_game', (gameId) => {
    try {
      const normalizedGameId = gameId.trim().toUpperCase();
      const game = games.get(normalizedGameId);
      
      if (!game) {
        socket.emit('error', 'Game not found');
        return;
      }

      if (game.players.length < 2) {
        socket.emit('error', 'Need at least 2 players to start!');
        return;
      }

      if (game.startGame()) {
        console.log(`🎮 Game started: ${normalizedGameId}`);
        
        // Send each player their own game state
        game.players.forEach(player => {
          io.to(player.id).emit('game_started', game.getGameState(player.id));
        });
      }
    } catch (error) {
      console.error('Error starting game:', error);
      socket.emit('error', 'Failed to start game');
    }
  });

  socket.on('perform_action', (gameId, actionName, targetId) => {
    try {
      const normalizedGameId = gameId.trim().toUpperCase();
      const game = games.get(normalizedGameId);
      
      if (!game) {
        socket.emit('error', 'Game not found');
        return;
      }

      const actionResult = game.executeAction(socket.id, actionName, targetId);
      
      if (!actionResult.success) {
        socket.emit('error', actionResult.message);
        return;
      }

      console.log(`🎬 Action: ${actionResult.message}`);

      // Broadcast action to all players
      game.players.forEach(player => {
        io.to(player.id).emit('action_started', {
          action: actionResult,
          gameState: game.getGameState(player.id)
        });
      });

      // If action is not challengeable or blockable, execute immediately
      if (!actionResult.challengeable && !actionResult.blockable) {
        setTimeout(() => {
          const continueResult = game.continueAction();
          
          game.players.forEach(player => {
            io.to(player.id).emit('action_resolved', {
              result: continueResult,
              gameState: game.getGameState(player.id)
            });
          });

          if (game.isGameOver()) {
            const winner = game.getAlivePlayers()[0];
            io.to(normalizedGameId).emit('game_over', { 
              winner: winner.name,
              gameId: normalizedGameId
            });
          }
        }, 500);
      }

    } catch (error) {
      console.error('Error performing action:', error);
      socket.emit('error', 'Failed to perform action');
    }
  });

  socket.on('pass_action', (gameId) => {
    try {
      const normalizedGameId = gameId.trim().toUpperCase();
      const game = games.get(normalizedGameId);
      
      if (!game) {
        socket.emit('error', 'Game not found');
        return;
      }

      console.log(`⏭️ Action passed, continuing...`);

      const result = game.continueAction();
      
      game.players.forEach(player => {
        io.to(player.id).emit('action_resolved', {
          result: result,
          gameState: game.getGameState(player.id)
        });
      });

      if (game.isGameOver()) {
        const winner = game.getAlivePlayers()[0];
        io.to(normalizedGameId).emit('game_over', { 
          winner: winner.name,
          gameId: normalizedGameId
        });
      }

    } catch (error) {
      console.error('Error passing action:', error);
      socket.emit('error', 'Failed to pass action');
    }
  });

  socket.on('challenge_action', (gameId, challengerId) => {
    try {
      const normalizedGameId = gameId.trim().toUpperCase();
      const game = games.get(normalizedGameId);
      
      if (!game) {
        socket.emit('error', 'Game not found');
        return;
      }

      const challengeResult = game.challengeAction(challengerId, game.currentActionPlayer);
      
      if (!challengeResult.success) {
        socket.emit('error', challengeResult.message);
        return;
      }

      console.log(`⚔️ Challenge: ${challengeResult.message}`);

      game.players.forEach(player => {
        io.to(player.id).emit('challenge_resolved', {
          challenge: challengeResult,
          gameState: game.getGameState(player.id)
        });
      });

      // If challenge succeeded (claimer had role), continue action
      if (challengeResult.hasRole) {
        setTimeout(() => {
          const continueResult = game.continueAction();
          
          game.players.forEach(player => {
            io.to(player.id).emit('action_resolved', {
              result: continueResult,
              gameState: game.getGameState(player.id)
            });
          });

          if (game.isGameOver()) {
            const winner = game.getAlivePlayers()[0];
            io.to(normalizedGameId).emit('game_over', { 
              winner: winner.name,
              gameId: normalizedGameId
            });
          }
        }, 2000);
      }

      if (game.isGameOver()) {
        const winner = game.getAlivePlayers()[0];
        io.to(normalizedGameId).emit('game_over', { 
          winner: winner.name,
          gameId: normalizedGameId
        });
      }

    } catch (error) {
      console.error('Error challenging action:', error);
      socket.emit('error', 'Failed to challenge action');
    }
  });

  socket.on('block_action', (gameId, blockerId) => {
    try {
      const normalizedGameId = gameId.trim().toUpperCase();
      const game = games.get(normalizedGameId);
      
      if (!game) {
        socket.emit('error', 'Game not found');
        return;
      }

      const blockResult = game.blockAction(blockerId, null);
      
      if (!blockResult.success) {
        socket.emit('error', blockResult.message);
        return;
      }

      console.log(`🛡️ Block: ${blockResult.message}`);

      game.players.forEach(player => {
        io.to(player.id).emit('block_started', {
          block: blockResult,
          gameState: game.getGameState(player.id)
        });
      });

    } catch (error) {
      console.error('Error blocking action:', error);
      socket.emit('error', 'Failed to block action');
    }
  });

  socket.on('challenge_block', (gameId, challengerId) => {
    try {
      const normalizedGameId = gameId.trim().toUpperCase();
      const game = games.get(normalizedGameId);
      
      if (!game) {
        socket.emit('error', 'Game not found');
        return;
      }

      const challengeResult = game.challengeBlock(challengerId);
      
      if (!challengeResult.success) {
        socket.emit('error', challengeResult.message);
        return;
      }

      console.log(`⚔️ Block challenge: ${challengeResult.message}`);

      game.players.forEach(player => {
        io.to(player.id).emit('challenge_resolved', {
          challenge: challengeResult,
          gameState: game.getGameState(player.id)
        });
      });

      // If blocker didn't have role, continue action
      if (!challengeResult.hasRole) {
        setTimeout(() => {
          const continueResult = game.continueAction();
          
          game.players.forEach(player => {
            io.to(player.id).emit('action_resolved', {
              result: continueResult,
              gameState: game.getGameState(player.id)
            });
          });

          if (game.isGameOver()) {
            const winner = game.getAlivePlayers()[0];
            io.to(normalizedGameId).emit('game_over', { 
              winner: winner.name,
              gameId: normalizedGameId
            });
          }
        }, 2000);
      }

      if (game.isGameOver()) {
        const winner = game.getAlivePlayers()[0];
        io.to(normalizedGameId).emit('game_over', { 
          winner: winner.name,
          gameId: normalizedGameId
        });
      }

    } catch (error) {
      console.error('Error challenging block:', error);
      socket.emit('error', 'Failed to challenge block');
    }
  });

  socket.on('accept_block', (gameId) => {
    try {
      const normalizedGameId = gameId.trim().toUpperCase();
      const game = games.get(normalizedGameId);
      
      if (!game) {
        socket.emit('error', 'Game not found');
        return;
      }

      game.acceptBlock();

      console.log(`✅ Block accepted`);

      game.players.forEach(player => {
        io.to(player.id).emit('action_resolved', {
          result: { message: 'Action was blocked!' },
          gameState: game.getGameState(player.id)
        });
      });

    } catch (error) {
      console.error('Error accepting block:', error);
      socket.emit('error', 'Failed to accept block');
    }
  });

  socket.on('exchange_roles', (gameId, playerId, keptRoles) => {
    try {
      const normalizedGameId = gameId.trim().toUpperCase();
      const game = games.get(normalizedGameId);
      
      if (!game) {
        socket.emit('error', 'Game not found');
        return;
      }

      if (game.exchangeRoles(playerId, keptRoles)) {
        console.log(`🔄 ${playerId} exchanged roles`);
        
        game.nextTurn();

        game.players.forEach(player => {
          io.to(player.id).emit('action_resolved', {
            result: { message: 'Exchange completed!' },
            gameState: game.getGameState(player.id)
          });
        });
      } else {
        socket.emit('error', 'Invalid exchange');
      }

    } catch (error) {
      console.error('Error exchanging roles:', error);
      socket.emit('error', 'Failed to exchange roles');
    }
  });

  socket.on('disconnect', () => {
    try {
      const playerData = players.get(socket.id);
      if (playerData) {
        const game = games.get(playerData.gameId);
        if (game) {
          game.removePlayer(socket.id);
          console.log(`❌ ${playerData.name} left game ${playerData.gameId}`);
          
          io.to(playerData.gameId).emit('lobby_update', {
            players: game.players.map(p => ({ id: p.id, name: p.name })),
            gameId: playerData.gameId,
            gamePhase: game.gamePhase
          });
          
          if (game.players.length === 0) {
            games.delete(playerData.gameId);
            console.log(`🗑️ Game deleted: ${playerData.gameId}`);
          }
        }
      }
      players.delete(socket.id);
      console.log(`❌ Player disconnected: ${socket.id}`);
    } catch (error) {
      console.error('Error on disconnect:', error);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🎭 COUP Game Server running on http://0.0.0.0:${PORT}\n`);
});
